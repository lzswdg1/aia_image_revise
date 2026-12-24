/**
 * End-to-end acceptance demo.
 *
 * Uses real providers when keys are configured; otherwise switches both sides to
 * the clearly labelled offline fixtures so the UI/server flow is still runnable.
 *
 *   npm run demo
 *
 * Outputs go to verify-out/demo/ (images + traces + summary.json).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildServer } from '../src/server.ts';
import { loadDotEnv } from '../src/env-file.ts';
import {
  getDocument,
  makeSelectionPayload,
  makeTwoCupsPng,
  runTurn,
  uploadDocument,
} from '../tests/helpers.ts';

loadDotEnv();
const outDir = path.resolve(process.env.DEMO_OUT_DIR || 'verify-out/demo');
fs.mkdirSync(outDir, { recursive: true });

const env: NodeJS.ProcessEnv = { ...process.env };
if (!env.LLM_API_KEY && !env.LLM_PROVIDER) env.LLM_PROVIDER = 'fixture';
if (!env.GEMINI_API_KEY && !env.IMAGE_BACKEND) env.IMAGE_BACKEND = 'fixture';
env.DATA_DIR = env.DEMO_DATA_DIR || fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'gemini-image-agent-demo-'));

const bundle = await buildServer({ env });
const app = bundle.app;
const fixtureMode = bundle.llm.fixture || bundle.backend.id === 'fixture';
console.log(
  `[demo] orchestrator=${bundle.llm.id} image-backend=${bundle.backend.id} fixtureMode=${fixtureMode} out=${outDir}`,
);
if (fixtureMode) {
  console.log('[demo] FIXTURE MODE: results are offline test fixtures, NOT real model calls.');
}

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, condition: unknown, detail = ''): void {
  const ok = Boolean(condition);
  checks.push({ name, ok, ...(detail ? { detail } : {}) });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) throw new Error(`CHECK FAILED: ${name} ${detail}`);
}

async function image(app: Awaited<ReturnType<typeof buildServer>>['app'], url: string, file: string): Promise<Buffer> {
  const response = await app.inject({ method: 'GET', url });
  assert.equal(response.statusCode, 200, `GET ${url}`);
  fs.writeFileSync(path.join(outDir, file), response.rawPayload);
  return response.rawPayload;
}

async function accept(app: Awaited<ReturnType<typeof buildServer>>['app'], docId: string, draftId: string): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: `/api/documents/${docId}/drafts/${draftId}/accept`,
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json().versionId;
}

async function main() {
  const png = await makeTwoCupsPng();
  fs.writeFileSync(path.join(outDir, '00-two-cups-upload.png'), png);

  /* ------------------------------------------------------------------ */
  /* 1. upload → standardized original version                          */
  /* ------------------------------------------------------------------ */
  console.log('\n[1] 上传两个杯子的图片，得到标准化原始版本');
  let doc = await uploadDocument(app, png, '两个杯子的上传图');
  const v1 = doc.versions[0];
  check('原始版本 1024×768', v1.width === 1024 && v1.height === 768);
  check('前端图片引用指向标准化版本', v1.imageUrl === `/api/images/versions/${v1.id}`);

  /* ------------------------------------------------------------------ */
  /* 2. generate → draft → accept                                        */
  /* ------------------------------------------------------------------ */
  console.log('\n[2] 聊天生图 → 待采纳预览 → 采纳为 v2');
  let r = await runTurn(app, doc.id, '生成一张蓝色的抽象风景图');
  check('工具轨迹是 generate_image', r.turn.traces.map((t: { name: string }) => t.name).join(',') === 'generate_image');
  check('工具轨迹有耗时', r.turn.traces[0].durationMs >= 0 && Boolean(r.turn.traces[0].startedAt));
  check('生图只返回待采纳预览', Boolean(r.document.previewDraft) && r.document.versions.length === 1);
  await image(app, r.document.previewDraft.imageUrl, '01-generated-draft.png');
  const draft1 = r.document.previewDraft.id;
  const generatedId = await accept(app, doc.id, draft1);
  doc = await getDocument(app, doc.id);
  check('采纳后创建 v2', doc.versions.length === 2 && doc.currentVersionId === generatedId);
  check('v2 父版本是上传版本', doc.versions.find((v: { id: string }) => v.id === generatedId).parentId === v1.id);
  await image(app, `/api/images/versions/${generatedId}`, '01-generated-accepted.png');

  /* ------------------------------------------------------------------ */
  /* 3. brush/rect selection → edit_region → accept                      */
  /* ------------------------------------------------------------------ */
  console.log('\n[3] 确认选区 → edit_region → 采纳为 v3');
  const beforeSelection = await getDocument(app, doc.id);
  const currentVersion = beforeSelection.versions.find(
    (v: { id: string }) => v.id === beforeSelection.currentVersionId,
  );
  const currentPng = (
    await app.inject({ method: 'GET', url: `/api/images/versions/${currentVersion.id}` })
  ).rawPayload;
  const payload = await makeSelectionPayload(currentPng, currentVersion.width, currentVersion.height);
  const selectionResponse = await app.inject({
    method: 'POST',
    url: `/api/documents/${doc.id}/selections`,
    payload: {
      baseVersionId: currentVersion.id,
      revision: beforeSelection.rev,
      versionId: currentVersion.id,
      maskPng: payload.maskPng.toString('base64'),
      annotatedPng: payload.annotatedPng.toString('base64'),
      bbox: payload.bbox,
    },
  });
  check('选区提交成功', selectionResponse.statusCode === 200, selectionResponse.body.slice(0, 160));
  const selection = selectionResponse.json().selection;
  check('选区有 bbox 与白色像素', Boolean(selection.bbox) && selection.whitePixels > 0);
  await image(app, selection.maskUrl, '02-mask-png.png');
  await image(app, selection.annotatedUrl, '02-annotated-png.png');

  r = await runTurn(app, doc.id, '把杯子的颜色改成红色');
  check('带选区时走 edit_region', r.turn.traces.map((t: { name: string }) => t.name).join(',') === 'edit_region');
  check('轨迹标记带选区且 selection_id 一致', r.turn.traces[0].hasSelection === true && r.turn.traces[0].selectionId === selection.id);
  await image(app, r.document.previewDraft.imageUrl, '03-region-draft.png');
  const regionId = await accept(app, doc.id, r.document.previewDraft.id);
  doc = await getDocument(app, doc.id);
  check('区域编辑采纳为 v3', doc.versions.length === 3 && doc.currentVersionId === regionId);
  check('v3 kind=region_edit', doc.versions.find((v: { id: string }) => v.id === regionId).kind === 'region_edit');

  /* ------------------------------------------------------------------ */
  /* 4. clear selection → text edit → accept → v4                       */
  /* ------------------------------------------------------------------ */
  console.log('\n[4] 清除选区 → 文本改图 edit_image → 采纳为 v4');
  const cleared = await app.inject({ method: 'DELETE', url: `/api/documents/${doc.id}/selection` });
  check('清除选区后 currentSelectionId=null', cleared.json().document.currentSelectionId === null);
  r = await runTurn(app, doc.id, '把背景换成黄色');
  check('无选区时走 edit_image', r.turn.traces.map((t: { name: string }) => t.name).join(',') === 'edit_image');
  check('该轨迹无选区', r.turn.traces[0].hasSelection === false);
  await image(app, r.document.previewDraft.imageUrl, '04-text-edit-draft.png');
  const v4 = await accept(app, doc.id, r.document.previewDraft.id);
  doc = await getDocument(app, doc.id);
  check('文本改图采纳为 v4', doc.versions.length === 4 && doc.currentVersionId === v4);

  /* ------------------------------------------------------------------ */
  /* 5. history switch / undo / redo / export / compare data            */
  /* ------------------------------------------------------------------ */
  console.log('\n[5] 历史切换、撤销重做、导出、原图对比数据');
  const switchTo = async (versionId: string) => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/canvas/switch-version`,
      payload: { versionId },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().document;
  };
  let switched = await switchTo(v1.id);
  check('用户切版本递增修订号并切换成功', switched.currentVersionId === v1.id && switched.rev > doc.rev);
  check('切版本清空旧选区', switched.currentSelectionId === null);
  switched = await switchTo(v4);
  check('切回 v4', switched.currentVersionId === v4);

  const undo = await app.inject({ method: 'POST', url: `/api/documents/${doc.id}/undo` });
  check('撤销回到父版本 v3', undo.json().document.currentVersionId === regionId);
  const redo = await app.inject({ method: 'POST', url: `/api/documents/${doc.id}/redo` });
  check('重做走向活动子版本 v4', redo.json().document.currentVersionId === v4);
  doc = await getDocument(app, doc.id);

  const v4Version = doc.versions.find((v: { id: string }) => v.id === v4);
  check('当前 v4 有父版本，可在 UI 开启原图对比滑块', Boolean(v4Version.parentId));

  const exported = await app.inject({ method: 'GET', url: `/api/documents/${doc.id}/export` });
  check('导出当前已采纳 PNG', exported.statusCode === 200 && /image\/png/.test(exported.headers['content-type'] as string));
  check(
    '导出带 attachment 头',
    String(exported.headers['content-disposition'] || '').includes('attachment'),
  );
  fs.writeFileSync(path.join(outDir, '05-export-current-v4.png'), exported.rawPayload);

  /* ------------------------------------------------------------------ */
  /* 6. ambiguity → inspect_image → clarification → selection → region   */
  /* ------------------------------------------------------------------ */
  console.log('\n[6] 两个杯子 + “把杯子改红” → inspect_image → 追问 → 选区 → edit_region');
  const ambiguityDoc = await uploadDocument(app, png, '两个杯子（歧义验收）');
  let amb = await runTurn(app, ambiguityDoc.id, '把杯子改红');
  check(
    '先出现 inspect_image',
    amb.turn.traces.map((t: { name: string }) => t.name).join(',') === 'inspect_image',
  );
  check('inspect_image 返回多个候选', amb.turn.traces[0].result.match_count === 2);
  check('助手追问而不是直接编辑', /候选/.test(amb.turn.assistantText) && amb.document.previewDraft === null);
  check('澄清阶段版本树未变', amb.document.versions.length === 1);
  fs.writeFileSync(path.join(outDir, '06-ambiguity-assistant.txt'), amb.turn.assistantText + '\n');

  const ambCurrent = amb.document.versions.find(
    (v: { id: string }) => v.id === amb.document.currentVersionId,
  );
  const ambPng = (
    await app.inject({ method: 'GET', url: `/api/images/versions/${ambCurrent.id}` })
  ).rawPayload;
  const ambPayload = await makeSelectionPayload(ambPng, ambCurrent.width, ambCurrent.height);
  const ambSel = await app.inject({
    method: 'POST',
    url: `/api/documents/${ambiguityDoc.id}/selections`,
    payload: {
      baseVersionId: ambCurrent.id,
      revision: amb.document.rev,
      versionId: ambCurrent.id,
      maskPng: ambPayload.maskPng.toString('base64'),
      annotatedPng: ambPayload.annotatedPng.toString('base64'),
      bbox: ambPayload.bbox,
    },
  });
  check('用户框选右侧杯子', ambSel.statusCode === 200);
  amb = await runTurn(app, ambiguityDoc.id, '把杯子改红');
  check(
    '确认目标后才进入 edit_region',
    amb.turn.traces.map((t: { name: string }) => t.name).join(',') === 'edit_region',
  );
  await image(app, amb.document.previewDraft.imageUrl, '06-ambiguity-region-draft.png');

  /* ------------------------------------------------------------------ */
  /* 7. Agent switch_version → edit_image in the same turn              */
  /* ------------------------------------------------------------------ */
  console.log('\n[7] “切回上一版，再把背景改成黄色” → switch_version → edit_image（同一轮）');
  doc = await getDocument(app, doc.id);
  const revBefore = doc.rev;
  const switchTurn = await runTurn(app, doc.id, '切回上一版，再把背景改成黄色');
  check(
    '同一轮按顺序调用 switch_version → edit_image',
    switchTurn.turn.traces.map((t: { name: string }) => t.name).join(',') === 'switch_version,edit_image',
  );
  check('switch_version 成功', switchTurn.turn.traces[0].status === 'ok');
  check(
    'switch_version 后 edit_image 没有误判过期',
    switchTurn.turn.traces[1].status === 'ok' && switchTurn.turn.traces[1].result.stale === undefined,
  );
  check('仅新轮次递增修订号（switch_version 不递增）', switchTurn.document.rev === revBefore + 1);
  check('本轮绑定的 version_id 与预览父版本相同', switchTurn.turn.boundVersionId === switchTurn.document.previewDraft.baseVersionId);
  await image(app, switchTurn.document.previewDraft.imageUrl, '07-after-switch-draft.png');
  const v5 = await accept(app, doc.id, switchTurn.document.previewDraft.id);
  doc = await getDocument(app, doc.id);
  const v5Version = doc.versions.find((v: { id: string }) => v.id === v5);
  check('v5 分支挂在切回的 v3 下', v5Version.parentId === regionId);
  check('旧分支 v4 被保留', Boolean(doc.versions.find((v: { id: string }) => v.id === v4)));

  /* ------------------------------------------------------------------ */
  /* summary                                                            */
  /* ------------------------------------------------------------------ */
  const summary = {
    date: new Date().toISOString(),
    mode: {
      orchestrator: bundle.llm.id,
      imageBackend: bundle.backend.id,
      fixture: fixtureMode,
    },
    checks,
    mainDocument: {
      id: doc.id,
      versions: doc.versions.map((v: { id: string; parentId: string | null; kind: string; label: string; width: number; height: number; activeChildId: string | null }) => ({
        id: v.id,
        parentId: v.parentId,
        kind: v.kind,
        label: v.label,
        width: v.width,
        height: v.height,
        activeChildId: v.activeChildId,
      })),
      currentVersionId: doc.currentVersionId,
    },
    turns: doc.turns.map((t: { userText: string; status: string; steps: number; traces: unknown[]; assistantText: string }) => ({
      userText: t.userText,
      status: t.status,
      steps: t.steps,
      traces: t.traces,
      assistantText: t.assistantText,
    })),
    ambiguityTurns: amb.turn.traces,
  };
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(outDir, 'traces.json'), JSON.stringify(summary.turns, null, 2));

  console.log(`\n[demo] PASS — ${checks.length} checks. Images + summary.json saved to ${outDir}`);
  console.log(`[demo] mode: ${fixtureMode ? 'FIXTURE (offline test fixtures)' : 'REAL providers'}`);
}

try {
  await main();
} catch (error) {
  console.error('\n[demo] FAILED:', error instanceof Error ? error.stack ?? error.message : String(error));
  fs.writeFileSync(
    path.join(outDir, 'summary.json'),
    JSON.stringify({ date: new Date().toISOString(), ok: false, error: String(error), checks }, null, 2),
  );
  process.exitCode = 1;
} finally {
  await app.close();
}
