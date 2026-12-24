import fs from 'node:fs';
import sharp from 'sharp';
import type { AppConfig } from './config.ts';
import type { EventHub } from './events.ts';
import { ImageBackendError } from './image-backend.ts';
import { ImageValidationError, normalizeOutput, previewDataUrl, validateHardMaskInput } from './image-utils.ts';
import type { Orchestrator } from './llm.ts';
import { newId, nowIso, type Store } from './store.ts';
import { SYSTEM_PROMPT, TOOL_BY_NAME } from './tool-defs.ts';
import type {
  ChatMessage,
  DocumentState,
  Draft,
  ImageBackend,
  ImageBackendResult,
  Selection,
  SelectionAssets,
  Snapshot,
  ToolTrace,
  Turn,
} from './types.ts';

export const MAX_TOOL_STEPS = 6;
/** How many completed turns are carried into the next DeepSeek call. */
export const MAX_HISTORY_TURNS = 8;
/** Per-message text cap for history (keeps prompts short and cheap). */
export const MAX_HISTORY_MESSAGE_CHARS = 2000;

/** Strip bulky inline images/base64 and cap length before replaying old text. */
export function sanitizeHistoryText(text: string, limit = MAX_HISTORY_MESSAGE_CHARS): string {
  let cleaned = text
    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, '[image-data omitted]')
    .replace(/[A-Za-z0-9+/]{256,}={0,2}/g, '[base64 omitted]');
  cleaned = cleaned.trim();
  if (cleaned.length > limit) cleaned = `${cleaned.slice(0, limit)}…`;
  return cleaned;
}

function summarizeTraceForHistory(trace: ToolTrace): string {
  const result = (trace.result ?? {}) as Record<string, unknown>;
  const parts = [`${trace.name}:${trace.status}`];
  if (trace.name === 'inspect_image' && 'match_count' in result) {
    parts.push(`match_count=${result.match_count === null ? 'null' : String(result.match_count)}`);
    if (result.uncertain === true) parts.push('uncertain');
  }
  const draftId = result.draft_id ?? trace.draftId;
  if (draftId) parts.push(`draft_id=${String(draftId)}`);
  if (trace.name === 'switch_version' && typeof result.version_id === 'string') {
    parts.push(`version_id=${result.version_id}`);
  }
  if (trace.hasSelection) parts.push('with_selection');
  if ((trace.status === 'error' || trace.status === 'stale') && typeof result.error === 'string') {
    parts.push(sanitizeHistoryText(result.error, 240));
  }
  return parts.join(' ');
}

/**
 * Build compact user/assistant text history for a document/session.
 * It is derived from the document's own turns (the per-document session log),
 * never from raw tool JSON / inline image data. Only recent completed turns are
 * replayed; each assistant message is text + a short tool-execution summary.
 */
export function buildConversationHistory(
  doc: DocumentState,
  excludeTurnId?: string,
): ChatMessage[] {
  const completed = doc.turns.filter(
    (turn) => turn.id !== excludeTurnId && turn.status !== 'running',
  );
  const recent = completed.slice(-MAX_HISTORY_TURNS);
  const history: ChatMessage[] = [];
  for (const turn of recent) {
    const userText = sanitizeHistoryText(turn.userText);
    if (userText) history.push({ role: 'user', content: userText });
    const parts: string[] = [];
    if (turn.assistantText.trim()) {
      parts.push(sanitizeHistoryText(turn.assistantText));
    }
    if (turn.traces.length > 0) {
      const summary = turn.traces.map(summarizeTraceForHistory).join('；');
      parts.push(`[工具执行摘要] ${sanitizeHistoryText(summary, 600)}`);
    }
    if (turn.status === 'error' && turn.error) {
      parts.push(`[本轮失败] ${sanitizeHistoryText(turn.error, 300)}`);
    }
    if (parts.length > 0) history.push({ role: 'assistant', content: parts.join('\n') });
  }
  return history;
}

interface Deps {
  config: AppConfig;
  store: Store;
  hub: EventHub;
  llm: Orchestrator;
  backend: ImageBackend;
}

type ToolResult = Record<string, unknown>;

function textArg(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function fail(code: string, error: string): ToolResult {
  return { ok: false, code, error };
}

function errorToResult(error: unknown): ToolResult {
  if (error instanceof ImageValidationError) return fail(error.code, error.message);
  if (error instanceof ImageBackendError) return fail(error.code, error.message);
  const message = error instanceof Error ? error.message : String(error);
  return fail('INTERNAL_ERROR', message);
}

export class Agent {
  readonly deps: Deps;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  /* ----------------------------- turn loop ----------------------------- */

  startTurn(doc: DocumentState, userText: string): Turn {
    const message = userText.trim();
    if (!message) throw new Error('消息不能为空');
    if (message.length > 8000) throw new Error('消息过长');
    doc.rev += 1; // user-side "发起新轮次" – invalidates any in-flight snapshot
    const turn: Turn = {
      id: newId('turn'),
      documentId: doc.id,
      userText: message,
      createdAt: nowIso(),
      status: 'running',
      boundVersionId: doc.currentVersionId,
      boundSelectionId: doc.currentSelectionId,
      rev: doc.rev,
      requestId: newId('req'),
      messages: [],
      traces: [],
      assistantText: '',
      steps: 0,
    };
    doc.turns.push(turn);
    doc.activeTurnId = turn.id;
    // Carry recent per-document conversation text + tool summaries into every
    // model call of this turn so references like “刚才那个” keep context.
    const history = buildConversationHistory(doc, turn.id);
    turn.messages.push(
      { role: 'system', content: SYSTEM_PROMPT },
      ...history,
      {
        role: 'user',
        content: `${message}\n\n[画布上下文] document_id=${doc.id}; version_id=${turn.boundVersionId ?? 'null'}; selection_id=${turn.boundSelectionId ?? 'null'}; rev=${turn.rev}`,
      },
    );
    this.deps.hub.emit(doc.id, {
      type: 'turn.started',
      data: {
        documentId: doc.id,
        document_id: doc.id,
        turnId: turn.id,
        turn_id: turn.id,
        rev: turn.rev,
        boundVersionId: turn.boundVersionId,
        boundSelectionId: turn.boundSelectionId,
      },
    });
    void this.runTurn(doc, turn);
    return turn;
  }

  private async runTurn(doc: DocumentState, turn: Turn): Promise<void> {
    try {
      for (let step = 1; step <= MAX_TOOL_STEPS; step++) {
        if (doc.rev !== turn.rev) {
          // A user action (new turn, switch, selection change, adopt, undo…)
          // superseded this turn: stop before spending another model/tool call.
          turn.status = 'done';
          if (!turn.assistantText) {
            turn.assistantText = '画布已被用户操作修改，本轮已停止；旧结果只保留在工具轨迹中。';
          }
          break;
        }
        turn.steps = step;
        const reply = await this.deps.llm.chat(turn.messages, doc, turn);
        const assistantMessage: ChatMessage = {
          role: 'assistant',
          content: reply.content || null,
          ...(reply.toolCalls.length > 0
            ? {
                tool_calls: reply.toolCalls.map((call) => ({
                  id: call.id,
                  type: 'function' as const,
                  function: { name: call.name, arguments: call.arguments },
                })),
              }
            : {}),
        };
        turn.messages.push(assistantMessage);
        if (reply.content.trim()) turn.assistantText = reply.content.trim();
        this.deps.hub.emit(doc.id, {
          type: 'assistant.message',
          data: { documentId: doc.id, turnId: turn.id, turn_id: turn.id, content: reply.content },
        });
        if (reply.toolCalls.length === 0) {
          turn.status = 'done';
          break;
        }

        // deepseek-flash may ignore parallel_tool_calls: enforce serially right here.
        let executedWriteTool = false;
        for (const call of reply.toolCalls) {
          const definition = TOOL_BY_NAME.get(call.name);
          let args: Record<string, unknown> = {};
          let parseError: string | null = null;
          try {
            const parsed = JSON.parse(call.arguments || '{}');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              args = parsed as Record<string, unknown>;
            } else parseError = '工具参数必须是 JSON 对象';
          } catch {
            parseError = '工具参数不是合法 JSON';
          }

          let result: ToolResult;
          let handled = false;
          if (!definition) {
            result = fail('UNKNOWN_TOOL', `未知工具：${call.name}`);
          } else if (parseError) {
            result = fail('INVALID_ARGUMENTS', `${call.name}: ${parseError}`);
          } else if (definition.write && executedWriteTool) {
            result = fail(
              'WRITE_TOOL_NOT_SERIALIZED',
              '同一条 assistant 消息内最多执行 1 个图像生成/编辑类写工具。请等这一批工具结果返回后，在下一条消息里分步执行。',
            );
          } else {
            if (definition.write) executedWriteTool = true;
            result = await this.runTool(doc, turn, step, call.name, args, call.id);
            handled = true;
          }

          if (!handled) {
            this.traceImmediate(doc, turn, step, call.name, args, result, call.id);
          }
          turn.messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name: call.name,
            content: JSON.stringify(result),
          });
        }
      }
      if (turn.status === 'running') {
        turn.status = 'done';
        turn.assistantText =
          turn.assistantText || `本轮已达到 ${MAX_TOOL_STEPS} 个工具步骤上限，先停在这里。`;
      }
    } catch (error) {
      turn.status = 'error';
      turn.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.deps.hub.emit(doc.id, {
        type: 'turn.finished',
        data: {
          documentId: doc.id,
          turnId: turn.id,
          turn_id: turn.id,
          status: turn.status,
          assistantText: turn.assistantText,
          error: turn.error,
        },
      });
      const current = doc.turns.find((t) => t.id === doc.activeTurnId);
      if (current?.status !== 'running') {
        doc.activeTurnId = doc.turns.filter((t) => t.status === 'running').at(-1)?.id ?? null;
      }
    }
  }

  /* ----------------------------- tool dispatch ----------------------------- */

  private async runTool(
    doc: DocumentState,
    turn: Turn,
    step: number,
    name: string,
    args: Record<string, unknown>,
    toolCallId: string,
  ): Promise<ToolResult> {
    const trace: ToolTrace = {
      id: newId('tr'),
      turnId: turn.id,
      toolCallId,
      step,
      name,
      args,
      status: 'running',
      startedAt: nowIso(),
      versionId:
        typeof args.version_id === 'string'
          ? args.version_id
          : name === 'generate_image'
            ? null
            : turn.boundVersionId,
      selectionId:
        typeof args.selection_id === 'string' ? args.selection_id : turn.boundSelectionId,
      hasSelection:
        typeof args.selection_id === 'string' ? true : Boolean(turn.boundSelectionId),
    };
    turn.traces.push(trace);
    this.deps.hub.emit(doc.id, {
      type: 'tool.started',
      data: {
        documentId: doc.id,
        turnId: turn.id,
        turn_id: turn.id,
        tool_call_id: toolCallId,
        tool_name: name,
        step,
        trace: { ...trace },
      },
    });
    const started = Date.now();
    let result: ToolResult;
    try {
      result = await this.dispatchTool(doc, turn, trace, name, args);
    } catch (error) {
      result = errorToResult(error);
    }
    trace.result = result;
    trace.durationMs = Date.now() - started;
    trace.finishedAt = nowIso();
    if (trace.status !== 'stale') {
      trace.status = result.stale === true ? 'stale' : result.ok === false ? 'error' : 'ok';
    }
    trace.versionId = (result.version_id as string | undefined) ?? trace.versionId ?? null;
    this.deps.hub.emit(doc.id, {
      type: 'tool.finished',
      data: {
        documentId: doc.id,
        turnId: turn.id,
        turn_id: turn.id,
        tool_call_id: toolCallId,
        tool_name: name,
        step,
        trace: { ...trace },
      },
    });
    return result;
  }

  private traceImmediate(
    doc: DocumentState,
    turn: Turn,
    step: number,
    name: string,
    args: Record<string, unknown>,
    result: ToolResult,
    toolCallId: string,
  ): void {
    const trace: ToolTrace = {
      id: newId('tr'),
      turnId: turn.id,
      toolCallId,
      step,
      name,
      args,
      status: 'error',
      startedAt: nowIso(),
      finishedAt: nowIso(),
      durationMs: 0,
      versionId: turn.boundVersionId,
      selectionId: turn.boundSelectionId,
      hasSelection: Boolean(turn.boundSelectionId),
      result,
      error: String(result.error ?? 'invalid arguments'),
    };
    turn.traces.push(trace);
    this.deps.hub.emit(doc.id, {
      type: 'tool.started',
      data: {
        documentId: doc.id,
        turnId: turn.id,
        turn_id: turn.id,
        tool_call_id: toolCallId,
        tool_name: name,
        step,
        trace: { ...trace, status: 'running' },
      },
    });
    this.deps.hub.emit(doc.id, {
      type: 'tool.finished',
      data: {
        documentId: doc.id,
        turnId: turn.id,
        turn_id: turn.id,
        tool_call_id: toolCallId,
        tool_name: name,
        step,
        trace: { ...trace },
      },
    });
  }

  private snapshot(doc: DocumentState, turn: Turn, toolCallId: string): Snapshot {
    return {
      documentId: doc.id,
      rev: doc.rev,
      versionId: turn.boundVersionId,
      selectionId: turn.boundSelectionId,
      requestId: turn.requestId,
      toolCallId,
    };
  }

  /** Re-check the canvas snapshot when the response returns. */
  private snapshotCurrent(doc: DocumentState, turn: Turn, snap: Snapshot): boolean {
    return (
      doc.rev === snap.rev &&
      doc.rev === turn.rev &&
      doc.currentVersionId === snap.versionId &&
      turn.boundVersionId === snap.versionId &&
      doc.currentSelectionId === snap.selectionId &&
      turn.boundSelectionId === snap.selectionId
    );
  }

  private canvasContext(doc: DocumentState, turn: Turn): ToolResult {
    const versionId = turn.boundVersionId;
    const selection = turn.boundSelectionId
      ? doc.selections[turn.boundSelectionId] ?? null
      : null;
    const validSelection = selection && selection.versionId === versionId ? selection : null;
    return {
      document_id: doc.id,
      document_name: doc.name,
      version_id: versionId,
      image_url: versionId ? `/api/images/versions/${versionId}` : null,
      selection_id: validSelection?.id ?? null,
      bbox: validSelection?.bbox ?? null,
      rev: doc.rev,
      request_id: turn.requestId,
    };
  }

  private async dispatchTool(
    doc: DocumentState,
    turn: Turn,
    trace: ToolTrace,
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const bound = turn.boundVersionId;

    if (doc.rev !== turn.rev) {
      // Never execute tools for a turn the user has already superseded.
      return {
        ok: false,
        stale: true,
        code: 'STALE_SNAPSHOT',
        error: '本轮已被新的用户操作取代，工具不再执行；旧结果只保留在工具轨迹中。',
      };
    }

    switch (name) {
      case 'generate_image': {
        const prompt = textArg(args, 'prompt');
        if (!prompt) return fail('INVALID_ARGUMENTS', 'generate_image 需要非空 prompt');
        const snap = this.snapshot(doc, turn, trace.toolCallId);
        let output: ImageBackendResult;
        try {
          output = await this.deps.backend.generate(prompt);
        } catch (error) {
          return errorToResult(error);
        }
        return this.commitOutput(doc, turn, trace, snap, output, {
          draftKind: 'generate',
          versionKind: 'generated',
          label: `生成：${prompt.slice(0, 24)}`,
          prompt,
        });
      }

      case 'inspect_image': {
        const versionId = textArg(args, 'version_id');
        const question = textArg(args, 'question');
        if (!versionId || !question) {
          return fail('INVALID_ARGUMENTS', 'inspect_image 需要 version_id 与 question');
        }
        const version = doc.versions[versionId];
        if (!version) return fail('VERSION_NOT_FOUND', `版本 ${versionId} 不属于当前文档`);
        const preview = await previewDataUrl(fs.readFileSync(this.deps.store.versionImagePath(versionId)));
        const outcome = await this.deps.llm.inspect(question, preview, {
          document: doc,
          versionId,
          turn,
        });
        trace.versionId = versionId;
        trace.hasSelection = false;
        trace.selectionId = null;
        return {
          ok: true,
          ...outcome.result,
          vision_backend: this.deps.llm.id,
          fixture: this.deps.llm.fixture,
          ...(outcome.parseError ? { parse_error: true } : {}),
        };
      }

      case 'edit_image': {
        const prompt = textArg(args, 'prompt');
        if (!prompt) return fail('INVALID_ARGUMENTS', 'edit_image 需要非空 prompt');
        if (!bound) {
          return fail(
            'VERSION_REQUIRED',
            '当前还没有已采纳的图像版本；请先调用 generate_image 生成首张图（或上传图片）。',
          );
        }
        if (args.version_id !== undefined && args.version_id !== bound) {
          return fail(
            'VERSION_NOT_BOUND',
            `edit_image 只能编辑本轮绑定版本 ${bound}；如需换版本请先调用 switch_version。`,
          );
        }
        const sourcePng = fs.readFileSync(this.deps.store.versionImagePath(bound));
        const version = doc.versions[bound];
        if (!version) return fail('VERSION_NOT_FOUND', '当前绑定版本不存在');
        const snap = this.snapshot(doc, turn, trace.toolCallId);
        let output: ImageBackendResult;
        try {
          output = await this.deps.backend.edit({
            sourcePng,
            sourceWidth: version.width,
            sourceHeight: version.height,
            prompt,
          });
        } catch (error) {
          return errorToResult(error);
        }
        return this.commitOutput(doc, turn, trace, snap, output, {
          draftKind: 'edit',
          versionKind: 'edited',
          label: `改图：${prompt.slice(0, 24)}`,
          prompt,
        });
      }

      case 'edit_region':
      case 'remove_object': {
        const isRemove = name === 'remove_object';
        const prompt = isRemove ? textArg(args, 'target') : textArg(args, 'prompt');
        if (!prompt) {
          return fail('INVALID_ARGUMENTS', `${name} 需要非空的 ${isRemove ? 'target' : 'prompt'}`);
        }
        if (!bound) {
          return fail(
            'VERSION_REQUIRED',
            '当前还没有已采纳的图像版本；请先调用 generate_image 生成首张图（或上传图片）。',
          );
        }
        const requestedVersion =
          typeof args.version_id === 'string' && args.version_id ? args.version_id : bound;
        if (requestedVersion !== bound) {
          return fail(
            'VERSION_NOT_BOUND',
            `${name} 只能作用于本轮绑定版本 ${bound}；如需换版本请先调用 switch_version。`,
          );
        }
        const requestedSelection =
          typeof args.selection_id === 'string' && args.selection_id ? args.selection_id : null;
        if (!isRemove && !requestedSelection) {
          return fail('INVALID_ARGUMENTS', 'edit_region 需要 selection_id');
        }
        if (requestedSelection !== null) {
          if (requestedSelection !== turn.boundSelectionId) {
            return fail(
              'SELECTION_NOT_BOUND',
              `selection_id 必须是本轮确认的当前选区 ${turn.boundSelectionId ?? 'null'}`,
            );
          }
        }
        const version = doc.versions[bound];
        if (!version) return fail('VERSION_NOT_FOUND', '当前绑定版本不存在');
        const selection = requestedSelection ? doc.selections[requestedSelection] : undefined;
        if (requestedSelection) {
          if (!selection) return fail('SELECTION_NOT_FOUND', '选区不存在');
          if (selection.versionId !== bound) {
            return fail('SELECTION_VERSION_MISMATCH', '选区不属于本轮绑定版本');
          }
        }

        const sourcePng = fs.readFileSync(this.deps.store.versionImagePath(bound));
        const editPrompt = isRemove
          ? `移除并自然补全以下目标：${prompt}. Keep the rest of the image unchanged.`
          : prompt;
        let assets: SelectionAssets | undefined;
        if (selection) {
          const maskPng = fs.readFileSync(this.deps.store.maskPath(selection.id));
          const annotatedPng = fs.readFileSync(this.deps.store.annotatedPath(selection.id));
          const meta = await sharp(sourcePng).metadata();
          validateHardMaskInput(
            {
              width: meta.width ?? 0,
              height: meta.height ?? 0,
              hasAlpha: meta.hasAlpha === true,
              mime: 'image/png',
            },
            { width: selection.width, height: selection.height, whitePixels: selection.whitePixels },
          );
          assets = {
            maskPng,
            annotatedPng,
            bbox: selection.bbox,
            selectionId: selection.id,
            whitePixels: selection.whitePixels,
          };
        }
        const snap = this.snapshot(doc, turn, trace.toolCallId);
        let output: ImageBackendResult;
        try {
          output = await this.deps.backend.edit({
            sourcePng,
            sourceWidth: version.width,
            sourceHeight: version.height,
            prompt: editPrompt,
            ...(assets ? { selection: assets } : {}),
          });
        } catch (error) {
          return errorToResult(error);
        }
        return this.commitOutput(doc, turn, trace, snap, output, {
          draftKind: isRemove ? 'remove' : 'edit_region',
          versionKind: isRemove ? 'erased' : 'region_edit',
          label: isRemove ? `擦除：${prompt.slice(0, 24)}` : `区域编辑：${prompt.slice(0, 24)}`,
          prompt,
        });
      }

      case 'get_canvas_context':
        return { ok: true, ...this.canvasContext(doc, turn) };

      case 'switch_version': {
        const versionId = textArg(args, 'version_id');
        if (!versionId) return fail('INVALID_ARGUMENTS', 'switch_version 需要 version_id');
        const version = doc.versions[versionId];
        if (!version) return fail('VERSION_NOT_FOUND', `版本 ${versionId} 不属于当前文档`);
        // Agent-internal switch: do NOT bump the external revision. Refresh the
        // turn binding + snapshot so the next edit in this same turn is valid.
        doc.currentVersionId = versionId;
        const sel = doc.currentSelectionId ? doc.selections[doc.currentSelectionId] : undefined;
        if (sel && sel.versionId !== versionId) doc.currentSelectionId = null;
        turn.boundVersionId = versionId;
        turn.boundSelectionId = doc.currentSelectionId;
        turn.rev = doc.rev;
        trace.versionId = versionId;
        trace.selectionId = turn.boundSelectionId;
        trace.hasSelection = Boolean(turn.boundSelectionId);
        return { ok: true, switched: true, ...this.canvasContext(doc, turn) };
      }

      default:
        return fail('UNKNOWN_TOOL', `未知工具：${name}`);
    }
  }

  private async commitOutput(
    doc: DocumentState,
    turn: Turn,
    trace: ToolTrace,
    snap: Snapshot,
    output: ImageBackendResult,
    meta: {
      draftKind: Draft['kind'];
      versionKind: 'generated' | 'edited' | 'region_edit' | 'erased';
      label: string;
      prompt: string;
    },
  ): Promise<ToolResult> {
    if (!this.snapshotCurrent(doc, turn, snap)) {
      // Stale: keep the result only in the tool trace, never in previews/versions.
      try {
        fs.writeFileSync(this.deps.store.staleImagePath(trace.id), output.buffer);
        trace.staleImageUrl = `/api/images/traces/${trace.id}`;
      } catch {
        /* trace still records the stale status */
      }
      trace.status = 'stale';
      return {
        ok: false,
        stale: true,
        code: 'STALE_SNAPSHOT',
        error:
          '画布修订号、绑定版本或选区在等待响应期间发生变化，该结果已过期，只保留在工具轨迹中，未写入预览或版本。',
      };
    }
    // Defense-in-depth: every adopted candidate is opaque PNG ≤ 2K before it
    // can become a version image and therefore a future Hard Mask base_image.
    let standardized: ImageBackendResult;
    try {
      const normalized = await normalizeOutput(output.buffer);
      standardized = {
        buffer: normalized.buffer,
        mime: 'image/png',
        width: normalized.width,
        height: normalized.height,
      };
    } catch (error) {
      return errorToResult(error);
    }
    output = standardized;
    const draftId = newId('draft');
    const draft: Draft = {
      id: draftId,
      documentId: doc.id,
      baseVersionId: snap.versionId,
      prompt: meta.prompt,
      kind: meta.draftKind,
      width: output.width,
      height: output.height,
      createdAt: nowIso(),
      snapshot: snap,
      accepted: false,
      discarded: false,
      stale: false,
    };
    fs.writeFileSync(this.deps.store.draftImagePath(draftId), output.buffer);
    doc.drafts[draftId] = draft;
    trace.draftId = draftId;
    draft.versionKind = meta.versionKind;
    draft.label = meta.label;
    this.deps.hub.emit(doc.id, {
      type: 'draft.created',
      data: {
        documentId: doc.id,
        turnId: turn.id,
        draftId,
        draft: {
          id: draftId,
          prompt: draft.prompt,
          kind: draft.kind,
          baseVersionId: draft.baseVersionId,
          width: draft.width,
          height: draft.height,
          imageUrl: `/api/images/drafts/${draftId}`,
          snapshot: draft.snapshot,
        },
      },
    });
    return {
      ok: true,
      draft_id: draftId,
      status: 'pending_adoption',
      previewUrl: `/api/images/drafts/${draftId}`,
      width: output.width,
      height: output.height,
      backend: this.deps.backend.id,
      fixture: this.deps.backend.id === 'fixture',
      snapshot: {
        rev: snap.rev,
        version_id: snap.versionId,
        selection_id: snap.selectionId,
      },
      message: '已生成待采纳预览，需用户在界面点击「采纳」才会创建版本。',
    };
  }
}
