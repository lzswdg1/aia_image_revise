import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { Agent } from './agent.ts';
import { loadConfig, publicConfig, type AppConfig } from './config.ts';
import { EventHub } from './events.ts';
import {
  ImageValidationError,
  clampBBox,
  normalizeAnnotated,
  normalizeMask,
  normalizeUpload,
} from './image-utils.ts';
import { createImageBackend } from './image-backend.ts';
import { createOrchestrator } from './llm.ts';
import { newId, nowIso, Store } from './store.ts';
import type { DocumentState, Draft, ImageBackend, Selection, Turn } from './types.ts';
import type { Orchestrator } from './llm.ts';

export interface ServerBundle {
  app: FastifyInstance;
  config: AppConfig;
  store: Store;
  hub: EventHub;
  agent: Agent;
  llm: ReturnType<typeof createOrchestrator>;
  backend: ReturnType<typeof createImageBackend>;
}

export interface BuildServerOptions {
  env?: NodeJS.ProcessEnv;
  config?: AppConfig;
  dataDir?: string;
  /** Test seams: inject a fake orchestrator / backend. */
  llm?: Orchestrator;
  backend?: ImageBackend;
}

function decodeBase64Image(value: unknown): Buffer | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const raw = value.includes(',') ? value.slice(value.indexOf(',') + 1) : value;
  try {
    const buffer = Buffer.from(raw, 'base64');
    return buffer.length > 0 ? buffer : null;
  } catch {
    return null;
  }
}

function snapshotProblem(doc: DocumentState, draft: Draft): string | null {
  if (doc.rev !== draft.snapshot.rev) {
    return `画布修订号已变化（draft=${draft.snapshot.rev}，当前=${doc.rev}）`;
  }
  if (doc.currentVersionId !== draft.snapshot.versionId) {
    return '当前画布版本已变化';
  }
  if (doc.currentSelectionId !== draft.snapshot.selectionId) {
    return '当前选区已变化';
  }
  return null;
}

export async function buildServer(options: BuildServerOptions = {}): Promise<ServerBundle> {
  const config = options.config ?? loadConfig(options.env ?? process.env);
  if (options.dataDir) config.dataDir = options.dataDir;
  const store = new Store(config.dataDir);
  const hub = new EventHub();
  const llm = options.llm ?? createOrchestrator(config);
  const backend = options.backend ?? createImageBackend(config);
  const agent = new Agent({ config, store, hub, llm, backend });
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 * 1024 });

  function getDoc(id: string): DocumentState | undefined {
    return store.docs.get(id);
  }
  function changed(doc: DocumentState, reason: string) {
    hub.emit(doc.id, {
      type: 'document.changed',
      data: { documentId: doc.id, rev: doc.rev, reason },
    });
  }
  function bad(reply: any, code: number, error: string, extra: Record<string, unknown> = {}) {
    return reply.code(code).send({ ok: false, error, ...extra });
  }

  /* ----------------------------- health / config ----------------------------- */

  app.get('/api/health', async () => {
    const pub = publicConfig(config);
    return {
      ok: true,
      llm: { ...pub.llm, orchestrator: llm.id, fixture: llm.fixture, configured: llm.configured },
      image: {
        ...pub.image,
        selectionMode: backend.selectionMode,
        configured: backend.configured,
      },
      maxToolSteps: 6,
      toolSerialization: 'single-assistant-batch-at-most-one-image-write',
      documents: store.docs.size,
    };
  });

  /* ----------------------------- documents ----------------------------- */

  app.get('/api/documents', async () => ({
    documents: [...store.docs.values()].map((doc) => ({
      id: doc.id,
      name: doc.name,
      createdAt: doc.createdAt,
      currentVersionId: doc.currentVersionId,
      versions: doc.versionOrder.length,
    })),
  }));

  app.post('/api/documents', async (request, reply) => {
    const body = (request.body ?? {}) as { name?: string; dataBase64?: string };
    const hasUpload = typeof body.dataBase64 === 'string' && body.dataBase64.trim().length > 0;
    if (!hasUpload) {
      // Blank document: a direct chat prompt can call generate_image and the
      // first accepted candidate becomes the root version (no upload needed).
      const doc = store.createDocument((body.name || '新对话').slice(0, 120));
      return { ok: true, document: store.publicDocument(doc) };
    }
    const buffer = decodeBase64Image(body.dataBase64);
    if (!buffer) return bad(reply, 400, '缺少 dataBase64 图片数据');
    try {
      // Mandatory upload standardization: EXIF orientation → ≤2K proportional →
      // flatten alpha. Every canvas/mask/hard-mask input derives from this version.
      const normalized = await normalizeUpload(buffer);
      const doc = store.createDocument((body.name || '上传图片').slice(0, 120), {
        width: normalized.width,
        height: normalized.height,
        png: normalized.buffer,
      });
      return { ok: true, document: store.publicDocument(doc) };
    } catch (error) {
      if (error instanceof ImageValidationError) {
        return bad(reply, 400, error.message, { code: error.code });
      }
      throw error;
    }
  });

  app.get('/api/documents/:id', async (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return bad(reply, 404, '文档不存在');
    return { ok: true, document: store.publicDocument(doc) };
  });

  /* ----------------------------- user-side canvas ops ----------------------------- */

  app.post('/api/documents/:id/canvas/switch-version', async (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return bad(reply, 404, '文档不存在');
    const { versionId } = (request.body ?? {}) as { versionId?: string };
    if (!versionId || !doc.versions[versionId]) return bad(reply, 404, '版本不存在');
    // user-side version switch → bump external revision, invalidate in-flight
    doc.rev += 1;
    doc.currentVersionId = versionId;
    doc.currentSelectionId = null;
    changed(doc, 'user.switch_version');
    return { ok: true, document: store.publicDocument(doc) };
  });

  app.post('/api/documents/:id/canvas/document-switch', async (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return bad(reply, 404, '文档不存在');
    // user-side document switch → bump external revision, invalidate in-flight
    doc.rev += 1;
    doc.currentSelectionId = null;
    changed(doc, 'user.switch_document');
    return { ok: true, document: store.publicDocument(doc) };
  });

  app.post('/api/documents/:id/canvas/selection-touch', async (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return bad(reply, 404, '文档不存在');
    // user starts editing a selection → bump external revision, clear the old one
    doc.rev += 1;
    doc.currentSelectionId = null;
    changed(doc, 'user.selection_touch');
    return { ok: true, rev: doc.rev, document: store.publicDocument(doc) };
  });

  app.post('/api/documents/:id/selections', async (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return bad(reply, 404, '文档不存在');
    const body = (request.body ?? {}) as {
      baseVersionId?: string;
      versionId?: string;
      revision?: number | string;
      maskPng?: string;
      annotatedPng?: string;
      bbox?: unknown;
    };
    // New contract requires the client's *base* version + revision snapshot so
    // a selection cannot be written across a version or revision race.
    const baseVersionId = body.baseVersionId ?? body.versionId;
    if (typeof baseVersionId !== 'string' || baseVersionId.length === 0) {
      return bad(reply, 400, '缺少 baseVersionId');
    }
    if (body.baseVersionId && body.versionId && body.baseVersionId !== body.versionId) {
      return bad(reply, 400, 'baseVersionId 与 versionId 不一致');
    }
    const revision =
      typeof body.revision === 'number' ? body.revision : Number(body.revision);
    if (body.revision === undefined || !Number.isFinite(revision)) {
      return bad(reply, 400, '缺少 revision', { code: 'REVISION_REQUIRED' });
    }
    const version = doc.versions[baseVersionId];
    if (!version) return bad(reply, 404, '版本不存在');
    if (doc.currentVersionId !== baseVersionId) {
      return bad(reply, 409, '选区 baseVersionId 与文档当前活跃版本不一致', {
        code: 'BASE_VERSION_MISMATCH',
        currentVersionId: doc.currentVersionId,
        currentRevision: doc.rev,
      });
    }
    if (doc.rev !== revision) {
      return bad(reply, 409, '选区 revision 与画布当前修订号不一致', {
        code: 'REVISION_MISMATCH',
        currentVersionId: doc.currentVersionId,
        currentRevision: doc.rev,
      });
    }
    const maskBuffer = decodeBase64Image(body.maskPng);
    const annotatedBuffer = decodeBase64Image(body.annotatedPng);
    if (!maskBuffer || !annotatedBuffer) {
      return bad(reply, 400, '缺少 mask_png 或 annotated_png');
    }
    try {
      const mask = await normalizeMask(maskBuffer, { width: version.width, height: version.height });
      const annotated = await normalizeAnnotated(annotatedBuffer, {
        width: version.width,
        height: version.height,
      });
      const clientBBox = clampBBox(body.bbox);
      const id = newId('sel');
      fs.writeFileSync(store.maskPath(id), mask.maskPng);
      fs.writeFileSync(store.annotatedPath(id), annotated);
      const selection: Selection = {
        id,
        documentId: doc.id,
        versionId: version.id,
        bbox: mask.bbox,
        width: version.width,
        height: version.height,
        whitePixels: mask.whitePixels,
        createdAt: nowIso(),
      };
      doc.selections[id] = selection;
      doc.rev += 1; // user-side selection change
      doc.currentSelectionId = id;
      changed(doc, 'user.selection_commit');
      return {
        ok: true,
        selection: store.publicSelection(doc, selection),
        clientBBoxValid: clientBBox !== null,
        document: store.publicDocument(doc),
      };
    } catch (error) {
      if (error instanceof ImageValidationError) {
        return bad(reply, 400, error.message, { code: error.code });
      }
      throw error;
    }
  });

  app.delete('/api/documents/:id/selection', async (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return bad(reply, 404, '文档不存在');
    doc.rev += 1;
    doc.currentSelectionId = null;
    changed(doc, 'user.selection_clear');
    return { ok: true, document: store.publicDocument(doc) };
  });

  app.post('/api/documents/:id/undo', async (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return bad(reply, 404, '文档不存在');
    const current = doc.currentVersionId ? doc.versions[doc.currentVersionId] : undefined;
    if (!current) return bad(reply, 409, '还没有可撤销的版本');
    if (!current.parentId) return bad(reply, 409, '已经是初始版本，不能撤销');
    doc.rev += 1;
    doc.currentVersionId = current.parentId;
    doc.currentSelectionId = null;
    changed(doc, 'user.undo');
    return { ok: true, document: store.publicDocument(doc) };
  });

  app.post('/api/documents/:id/redo', async (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return bad(reply, 404, '文档不存在');
    const current = doc.currentVersionId ? doc.versions[doc.currentVersionId] : undefined;
    if (!current) return bad(reply, 409, '还没有可重做的版本');
    if (!current.activeChildId) return bad(reply, 409, '没有可重做的活动子版本');
    doc.rev += 1;
    doc.currentVersionId = current.activeChildId;
    doc.currentSelectionId = null;
    changed(doc, 'user.redo');
    return { ok: true, document: store.publicDocument(doc) };
  });

  /* ----------------------------- turns ----------------------------- */

  app.post('/api/documents/:id/turns', async (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return bad(reply, 404, '文档不存在');
    const { message } = (request.body ?? {}) as { message?: string };
    if (typeof message !== 'string' || !message.trim()) {
      return bad(reply, 400, '消息不能为空');
    }
    let turn: Turn;
    try {
      turn = agent.startTurn(doc, message);
    } catch (error) {
      return bad(reply, 400, error instanceof Error ? error.message : String(error));
    }
    return {
      ok: true,
      turnId: turn.id,
      turn: store.publicTurn(turn),
      document: store.publicDocument(doc),
    };
  });

  app.get('/api/documents/:id/turns', async (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return bad(reply, 404, '文档不存在');
    return { ok: true, turns: doc.turns.map((t) => store.publicTurn(t)) };
  });

  /* ----------------------------- drafts ----------------------------- */

  app.post('/api/documents/:id/drafts/:draftId/accept', async (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return bad(reply, 404, '文档不存在');
    const draft = doc.drafts[(request.params as { draftId: string }).draftId];
    if (!draft) return bad(reply, 404, '草稿不存在');
    if (draft.accepted) return bad(reply, 409, '草稿已被采纳');
    if (draft.discarded) return bad(reply, 409, '草稿已被丢弃');
    if (draft.stale) return bad(reply, 409, '草稿已过期', { code: 'STALE_SNAPSHOT' });
    const problem = snapshotProblem(doc, draft);
    if (problem) {
      // Re-check at adoption time: a stale draft can never create a version.
      draft.stale = true;
      draft.staleReason = problem;
      hub.emit(doc.id, { type: 'draft.stale', data: { documentId: doc.id, draftId: draft.id, reason: problem } });
      return bad(reply, 409, `草稿快照已过期：${problem}`, { code: 'STALE_SNAPSHOT', document: store.publicDocument(doc) });
    }
    const png = fs.readFileSync(store.draftImagePath(draft.id));
    const version = store.addVersion(doc, draft.baseVersionId, {
      kind: draft.versionKind ?? 'edited',
      label: draft.label ?? `编辑：${draft.prompt.slice(0, 24)}`,
      prompt: draft.prompt,
      width: draft.width,
      height: draft.height,
      png,
      originDraftId: draft.id,
    });
    draft.accepted = true;
    doc.rev += 1; // adoption switches the current (accepted) version
    doc.currentVersionId = version.id;
    doc.currentSelectionId = null;
    changed(doc, 'user.accept_draft');
    hub.emit(doc.id, {
      type: 'version.created',
      data: { documentId: doc.id, versionId: version.id, parentId: version.parentId, draftId: draft.id },
    });
    return { ok: true, versionId: version.id, document: store.publicDocument(doc) };
  });

  app.post('/api/documents/:id/drafts/:draftId/discard', async (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return bad(reply, 404, '文档不存在');
    const draft = doc.drafts[(request.params as { draftId: string }).draftId];
    if (!draft) return bad(reply, 404, '草稿不存在');
    if (draft.accepted) return bad(reply, 409, '草稿已被采纳');
    if (!draft.discarded) {
      draft.discarded = true;
      doc.rev += 1; // user-side canvas action
      changed(doc, 'user.discard_draft');
    }
    return { ok: true, document: store.publicDocument(doc) };
  });

  /* ----------------------------- SSE ----------------------------- */

  app.get('/api/documents/:id/events', (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return reply.code(404).send({ ok: false, error: '文档不存在' });
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.write(`event: hello\ndata: ${JSON.stringify({ documentId: doc.id, rev: doc.rev })}\n\n`);
    hub.addClient(doc.id, reply.raw);
  });

  /* ----------------------------- images ----------------------------- */

  function sendPng(reply: any, file: string, download?: string) {
    if (!fs.existsSync(file)) return bad(reply, 404, '图片不存在');
    reply.header('Content-Type', 'image/png');
    reply.header('Cache-Control', 'no-store');
    if (download) {
      reply.header(
        'Content-Disposition',
        `attachment; filename="${download.replace(/[^a-zA-Z0-9._-]/g, '_')}.png"; filename*=UTF-8''${encodeURIComponent(download)}.png`,
      );
    }
    return reply.send(fs.createReadStream(file));
  }

  app.get('/api/images/versions/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    let found = false;
    for (const doc of store.docs.values()) if (doc.versions[id]) found = true;
    if (!found) return bad(reply, 404, '版本图片不存在');
    return sendPng(reply, store.versionImagePath(id));
  });

  app.get('/api/images/drafts/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!fs.existsSync(store.draftImagePath(id))) return bad(reply, 404, '草稿图片不存在');
    return sendPng(reply, store.draftImagePath(id));
  });

  app.get('/api/images/selections/:id/:kind', async (request, reply) => {
    const { id, kind } = request.params as { id: string; kind: string };
    if (kind !== 'mask' && kind !== 'annotated') return bad(reply, 404, '未知选区图片类型');
    return sendPng(reply, kind === 'mask' ? store.maskPath(id) : store.annotatedPath(id));
  });

  app.get('/api/images/traces/:traceId', async (request, reply) => {
    const { traceId } = request.params as { traceId: string };
    if (!/^[a-z0-9_]+$/i.test(traceId)) return bad(reply, 400, '非法 trace id');
    return sendPng(reply, store.staleImagePath(traceId));
  });

  app.get('/api/documents/:id/export', async (request, reply) => {
    const doc = getDoc((request.params as { id: string }).id);
    if (!doc) return bad(reply, 404, '文档不存在');
    const versionId = doc.currentVersionId;
    if (!versionId) return bad(reply, 409, '还没有已采纳的版本可导出');
    return sendPng(reply, store.versionImagePath(versionId), `${doc.name.slice(0, 30)}-${versionId}`);
  });

  /* ----------------------------- static web ----------------------------- */

  const here = path.dirname(fileURLToPath(import.meta.url));
  const webDist = path.resolve(here, '..', 'web', 'dist');
  const indexFile = path.join(webDist, 'index.html');
  if (fs.existsSync(indexFile)) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/' });
    app.setNotFoundHandler((request, reply) => {
      if (request.method !== 'GET' || request.url.startsWith('/api/')) {
        return reply.code(404).send({ ok: false, error: 'not found' });
      }
      return reply.type('text/html').send(fs.readFileSync(indexFile));
    });
  } else {
    app.get('/', async (_request, reply) =>
      reply
        .type('text/html')
        .send('<p>Web bundle not built. Run <code>npm run build</code> first.</p>'),
    );
  }

  app.setErrorHandler((error, _request, reply) => {
    const message = error instanceof Error ? error.message : String(error);
    reply.code(500).send({ ok: false, error: message });
  });

  return { app, config, store, hub, agent, llm, backend };
}
