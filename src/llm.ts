import OpenAI from 'openai';
import type { AppConfig } from './config.ts';
import { openAiTools } from './tool-defs.ts';
import type { ChatMessage, DocumentState, Turn } from './types.ts';
import { newId } from './store.ts';

export interface InspectResult {
  match_count: number | null;
  candidates: Array<{ label: string; location: string }>;
  uncertain: boolean;
  note?: string;
}

export interface InspectOutcome {
  result: InspectResult;
  raw?: string;
  parseError?: string;
}

export interface AssistantReply {
  content: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
}

export interface Orchestrator {
  readonly id: 'deepseek' | 'openai-compatible' | 'fixture';
  readonly model: string;
  readonly configured: boolean;
  readonly fixture: boolean;
  chat(messages: ChatMessage[], doc: DocumentState, turn: Turn): Promise<AssistantReply>;
  inspect(
    question: string,
    previewDataUrl: string,
    context: { document: DocumentState; versionId: string; turn: Turn },
  ): Promise<InspectOutcome>;
}

export function uncertainInspect(note: string, raw?: string, parseError?: string): InspectOutcome {
  return {
    result: { match_count: null, candidates: [], uncertain: true, note },
    raw,
    parseError,
  };
}

/** Server-side validation of the vision JSON contract. Any failure → structured uncertain. */
export function coerceInspectResult(raw: string | null | undefined): InspectOutcome {
  const text = (raw ?? '').trim();
  if (!text) return uncertainInspect('识图子请求返回空响应，无法确定', raw ?? '');
  let parsed: unknown;
  try {
    const unfenced = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    const start = unfenced.indexOf('{');
    const end = unfenced.lastIndexOf('}');
    parsed = JSON.parse(start >= 0 && end > start ? unfenced.slice(start, end + 1) : unfenced);
  } catch (error) {
    return uncertainInspect('识图子请求的 JSON 解析失败，无法确定', raw ?? '', String(error));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return uncertainInspect('识图子请求返回的不是 JSON 对象', raw ?? '');
  }
  const obj = parsed as Record<string, unknown>;
  let matchCount: number | null = null;
  if (typeof obj.match_count === 'number' && Number.isInteger(obj.match_count) && obj.match_count >= 0) {
    matchCount = obj.match_count;
  } else if (obj.match_count !== null && obj.match_count !== undefined) {
    return uncertainInspect('match_count 字段不合法（需要非负整数或 null）', raw ?? '');
  }
  if (!Array.isArray(obj.candidates)) {
    return uncertainInspect('candidates 字段不是数组', raw ?? '');
  }
  const candidates: InspectResult['candidates'] = [];
  for (const item of obj.candidates) {
    if (
      item &&
      typeof item === 'object' &&
      typeof (item as Record<string, unknown>).label === 'string' &&
      typeof (item as Record<string, unknown>).location === 'string'
    ) {
      candidates.push({
        label: (item as { label: string }).label,
        location: (item as { location: string }).location,
      });
    } else {
      return uncertainInspect('candidates 条目的 label/location 字段不合法', raw ?? '');
    }
  }
  if (typeof obj.uncertain !== 'boolean') {
    return uncertainInspect('uncertain 字段不是布尔值', raw ?? '');
  }
  let uncertain = obj.uncertain;
  let note: string | undefined = typeof obj.note === 'string' ? obj.note : undefined;
  if (matchCount !== null && matchCount !== candidates.length) {
    uncertain = true;
    note = 'match_count 与 candidates 数量不一致，需要人工确认';
  }
  return { result: { match_count: matchCount, candidates, uncertain, note }, raw: raw ?? undefined };
}

/** DeepSeek / OpenAI-compatible orchestrator using the OpenAI JS SDK. */
export class OpenAiOrchestrator implements Orchestrator {
  readonly id: 'deepseek' | 'openai-compatible';
  readonly model: string;
  readonly configured: boolean;
  readonly fixture = false;
  private readonly client: OpenAI | null;
  private readonly provider: 'deepseek' | 'openai-compatible';

  constructor(config: AppConfig) {
    this.id = config.llm.provider === 'openai-compatible' ? 'openai-compatible' : 'deepseek';
    this.provider = this.id;
    this.model = config.llm.model;
    this.configured = Boolean(config.llm.apiKey);
    this.client = this.configured
      ? new OpenAI({ apiKey: config.llm.apiKey, baseURL: config.llm.baseURL })
      : null;
  }

  private requireClient(): OpenAI {
    if (!this.client) throw new Error('未设置 LLM_API_KEY，编排客户端不可用');
    return this.client;
  }

  private baseParams() {
    return {
      model: this.model,
      // The specification requires this ONLY for the deepseek provider.
      ...(this.provider === 'deepseek' ? { thinking: { type: 'disabled' } } : {}),
    };
  }

  async chat(messages: ChatMessage[]): Promise<AssistantReply> {
    const client = this.requireClient();
    const params = {
      ...this.baseParams(),
      messages,
      tools: openAiTools(),
      tool_choice: 'auto',
      stream: false,
    };
    // The `thinking` field is a DeepSeek extension not present in OpenAI types.
    const response = await client.chat.completions.create(params as never);
    const message = response.choices?.[0]?.message;
    if (!message) throw new Error('编排模型返回了空响应');
    const toolCalls: AssistantReply['toolCalls'] = [];
    for (const call of message.tool_calls ?? []) {
      if (call.type !== 'function' || !('function' in call)) continue;
      toolCalls.push({
        id: call.id || newId('call'),
        name: call.function?.name ?? '',
        arguments: call.function?.arguments ?? '{}',
      });
    }
    return { content: typeof message.content === 'string' ? message.content : '', toolCalls };
  }

  async inspect(question: string, previewDataUrl: string): Promise<InspectOutcome> {
    const client = this.requireClient();
    const prompt = [
      '你是一个严格的图像识别器。根据用户问题查看图片，只输出一个 JSON 对象，不要输出其他文字。',
      'JSON 字段：',
      '{"match_count": number 或 null, "candidates": [{"label": string, "location": string}], "uncertain": boolean}',
      'match_count 不确定时必须为 null；location 用自然语言描述位置（例如「画面左侧三分之一处」）。',
      '示例：{"match_count": 1, "candidates": [{"label": "白色杯子", "location": "画面中央偏左"}], "uncertain": false}',
      '不确定时示例：{"match_count": null, "candidates": [], "uncertain": true}',
      `用户问题：${question}`,
    ].join('\n');
    try {
      const response = await client.chat.completions.create({
        ...this.baseParams(),
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: previewDataUrl } },
            ],
          },
        ],
        response_format: { type: 'json_object' },
        stream: false,
      } as never);
      const text = response.choices?.[0]?.message?.content;
      return coerceInspectResult(typeof text === 'string' ? text : '');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return uncertainInspect(`识图子请求失败：${message}`);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Fixture orchestrator: deterministic scripted tool calls, no model.  */
/* ------------------------------------------------------------------ */

function parseJsonObject(text: string | undefined): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export class FixtureOrchestrator implements Orchestrator {
  readonly id = 'fixture' as const;
  readonly model = 'fixture-orchestrator';
  readonly configured = true;
  readonly fixture = true;

  async inspect(
    question: string,
    _previewDataUrl: string,
    context: { document: DocumentState; versionId: string; turn: Turn },
  ): Promise<InspectOutcome> {
    const text = question + ' ' + context.turn.userText;
    if (/杯|cup|mug/i.test(text)) {
      return {
        result: {
          match_count: 2,
          candidates: [
            { label: '左边的白色杯子', location: '画面左侧，约在横向三分之一处' },
            { label: '右边的蓝色杯子', location: '画面右侧，约在横向三分之二处' },
          ],
          uncertain: false,
          note: 'fixture 视觉夹具的固定答案（no real vision call）',
        },
        raw: 'fixture',
      };
    }
    return uncertainInspect('fixture 视觉夹具无法判断这个问题，请人工确认（no real vision call）', 'fixture');
  }

  async chat(messages: ChatMessage[], doc: DocumentState, turn: Turn): Promise<AssistantReply> {
    const last = messages[messages.length - 1];
    if (!last) return { content: '（fixture）没有收到消息。', toolCalls: [] };

    if (last.role === 'user') {
      return this.firstStep(turn, doc);
    }
    if (last.role === 'tool') {
      const callId = last.tool_call_id ?? '';
      let name = last.name ?? '';
      let args: Record<string, unknown> = {};
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!;
        if (m.role === 'assistant' && m.tool_calls) {
          const found = m.tool_calls.find((c) => c.id === callId);
          if (found) {
            name = found.function.name;
            args = parseJsonObject(found.function.arguments) ?? {};
            break;
          }
        }
      }
      let result: Record<string, unknown> = {};
      try {
        result = JSON.parse(last.content ?? '{}') as Record<string, unknown>;
      } catch {
        result = { error: 'tool result was not JSON' };
      }
      const ok = result.ok !== false;
      if (!ok) {
        const message = String(result.error ?? result.message ?? '工具执行失败');
        return { content: `（fixture）这一步没有成功：${message}`, toolCalls: [] };
      }
      if (result.stale === true) {
        return {
          content: '（fixture）画布在你等待时被修改，这次编辑结果已过期，只保留在工具轨迹中。请重新发起。',
          toolCalls: [],
        };
      }
      if (name === 'inspect_image') {
        const count = typeof result.match_count === 'number' ? result.match_count : null;
        const candidates = Array.isArray(result.candidates) ? result.candidates : [];
        if (result.uncertain === true || count === null || count !== 1) {
          if (count !== null && count > 1) {
            const labels = candidates
              .map((c, i) => `${i + 1}. ${(c as { label: string }).label}（${(c as { location: string }).location}）`)
              .join('；');
            return {
              content: `（fixture）图里找到 ${count} 个候选：${labels}。请告诉我是哪一个，或用画笔/矩形框选它。`,
              toolCalls: [],
            };
          }
          return {
            content: '（fixture）我没法确定目标，请再用文字说明，或用画笔/矩形框选。',
            toolCalls: [],
          };
        }
        const candidate = candidates[0] as { label: string; location: string };
        return {
          content: '',
          toolCalls: [
            {
              id: newId('call'),
              name: 'edit_image',
              arguments: JSON.stringify({
                prompt: `${turn.userText}（目标：${candidate.label}，${candidate.location}）`,
                version_id: turn.boundVersionId,
              }),
            },
          ],
        };
      }
      if (name === 'switch_version') {
        const rest = this.afterSwitchPrompt(turn.userText);
        if (rest) {
          return {
            content: '',
            toolCalls: [
              {
                id: newId('call'),
                name: 'edit_image',
                arguments: JSON.stringify({ prompt: rest, version_id: turn.boundVersionId }),
              },
            ],
          };
        }
        return {
          content: `（fixture）已切换到版本 ${String(result.version_id ?? turn.boundVersionId)}，本轮绑定已刷新。`,
          toolCalls: [],
        };
      }
      if (name === 'get_canvas_context') {
        return {
          content: `（fixture）当前画布版本 ${String(result.version_id ?? '')}，selection_id = ${String(result.selection_id ?? '无')}。`,
          toolCalls: [],
        };
      }
      // Write tools → never auto-accept; the UI owns adoption.
      return {
        content: `（fixture）已生成待采纳预览${result.draft_id ? `（draft ${String(result.draft_id)}）` : ''}。请在预览区点击「采纳」创建新版本。`,
        toolCalls: [],
      };
    }
    return { content: '（fixture）本轮结束。', toolCalls: [] };
  }

  private afterSwitchPrompt(text: string): string | null {
    const match = text.match(/[，,。\s]*(?:再|然后|并|接着|同时)\s*(.+)$/);
    if (match && match[1]) return match[1].trim();
    return null;
  }

  private firstStep(turn: Turn, doc: DocumentState): AssistantReply {
    const text = turn.userText.trim();
    const bound = turn.boundVersionId;
    const selection = turn.boundSelectionId ? doc.selections[turn.boundSelectionId] : undefined;
    const call = (name: string, args: Record<string, unknown>): AssistantReply => ({
      content: '',
      toolCalls: [{ id: newId('call'), name, arguments: JSON.stringify(args) }],
    });

    if (/(切回|切到|切换到|回到).*(上一版|上一个版本|上一版本|父版本)/.test(text)) {
      const current = bound ? doc.versions[bound] : undefined;
      if (!current?.parentId) {
        return { content: '（fixture）当前还没有可切换的上一版。', toolCalls: [] };
      }
      return call('switch_version', { version_id: current.parentId });
    }
    if (/切回|切换到|回到/.test(text) && /版本/.test(text)) {
      const target = Object.values(doc.versions)
        .filter((v) => v.id !== bound)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (target) return call('switch_version', { version_id: target.id });
    }
    if (!bound) {
      // Blank document: direct chat can only create the first image.
      if (/(生成|画一张|画个|创作)/.test(text)) {
        return call('generate_image', { prompt: text });
      }
      return {
        content: '（fixture）当前还没有图像版本，请先说「生成一张……」。',
        toolCalls: [],
      };
    }
    if (/杯子|cup|mug/i.test(text) && !selection) {
      return call('inspect_image', { version_id: bound, question: '图中一共有几个杯子？它们分别在哪里？' });
    }
    if (selection && /(改|涂|换|变|红|颜色|清理)/.test(text)) {
      return call('edit_region', { prompt: text, version_id: bound, selection_id: selection.id });
    }
    if (/(去掉|删除|移除|擦除|清除)/.test(text)) {
      return call('remove_object', {
        target: text,
        version_id: bound,
        ...(selection ? { selection_id: selection.id } : {}),
      });
    }
    if (/(生成|画一张|画个|创作)/.test(text)) {
      return call('generate_image', { prompt: text });
    }
    if (/(改|换|变|背景|颜色|色调)/.test(text)) {
      return call('edit_image', { prompt: text, version_id: bound });
    }
    if (/(识别|几个|数一下|看看|查看)/.test(text)) {
      return call('inspect_image', { version_id: bound, question: text });
    }
    return {
      content:
        '（fixture 编排器）可以试试：「生成一张…」「把背景换成黄色」「把杯子改红」或「切回上一版，再把背景改成黄色」。也可以先用画笔/矩形选一个区域再描述修改。',
      toolCalls: [],
    };
  }
}

export function createOrchestrator(config: AppConfig): Orchestrator {
  if (config.llm.provider === 'fixture') return new FixtureOrchestrator();
  return new OpenAiOrchestrator(config);
}

export type { ChatMessage };
