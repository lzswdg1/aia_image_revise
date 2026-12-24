import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTestContext,
  getDocument,
  makeTwoCupsPng,
  runTurn,
  uploadDocument,
  waitFor,
  waitForTurnEnd,
} from './helpers.ts';

const DELAYED = { FIXTURE_IMAGE_DELAY_MS: '450' };

async function waitForRunningTool(
  ctx: Awaited<ReturnType<typeof createTestContext>>,
  docId: string,
  turnId: string,
  name: string,
) {
  return waitFor(async () => {
    const doc = await getDocument(ctx.app, docId);
    const turn = doc.turns.find((t: { id: string }) => t.id === turnId);
    const trace = turn?.traces.find((t: { name: string; status: string }) => t.name === name && t.status === 'running');
    return trace ? doc : null;
  }, `running ${name}`);
}

test('RACE: user switch_version (away and back) invalidates a delayed image response; preview/version tree untouched', async () => {
  const ctx = await createTestContext(DELAYED);
  try {
    const doc = await uploadDocument(ctx.app, await makeTwoCupsPng());
    const v1 = doc.currentVersionId;

    // Setup a second version through a real delayed generate + accept.
    await runTurn(ctx.app, doc.id, '生成一张测试图');
    let current = await getDocument(ctx.app, doc.id);
    assert.ok(current.previewDraft);
    const accept = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/drafts/${current.previewDraft.id}/accept`,
    });
    assert.equal(accept.statusCode, 200);
    const v2 = accept.json().versionId;
    current = await getDocument(ctx.app, doc.id);
    assert.equal(current.currentVersionId, v2);
    assert.equal(current.versions.length, 2);

    const revBefore = current.rev;
    const turnResponse = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/turns`,
      payload: { message: '把背景改成红色' },
    });
    const turnId = turnResponse.json().turnId;
    await waitForRunningTool(ctx, doc.id, turnId, 'edit_image');

    // User switches away while the provider is still "thinking", then back.
    const away = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/canvas/switch-version`,
      payload: { versionId: v1 },
    });
    assert.equal(away.statusCode, 200);
    assert.equal(away.json().document.rev, revBefore + 2);
    const back = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/canvas/switch-version`,
      payload: { versionId: v2 },
    });
    assert.equal(back.statusCode, 200);
    assert.equal(back.json().document.rev, revBefore + 3);
    assert.equal(back.json().document.currentVersionId, v2);

    // Release the old response.
    const turn = await waitForTurnEnd(ctx.app, doc.id, turnId);
    const done = await getDocument(ctx.app, doc.id);

    assert.equal(turn.traces[0].name, 'edit_image');
    assert.equal(turn.traces[0].status, 'stale');
    assert.equal(turn.traces[0].result.stale, true);
    assert.equal(turn.traces[0].result.code, 'STALE_SNAPSHOT');
    assert.equal(turn.traces[0].draftId, undefined);
    assert.ok(turn.traces[0].staleImageUrl, 'stale result stays only in the trace');
    assert.equal(done.versions.length, 2, 'stale response must not create a version');
    assert.equal(done.previewDraft, null, 'stale response must not set a preview');
    assert.equal(done.currentVersionId, v2);
    assert.equal(done.rev, revBefore + 3);
    const state = ctx.bundle.store.docs.get(doc.id)!;
    assert.equal(
      Object.values(state.drafts).filter((d) => !d.accepted && !d.discarded).length,
      0,
      'stale response must not create any pending draft',
    );

    // The stale image is only reachable through the trace URL.
    const stale = await ctx.app.inject({
      method: 'GET',
      url: turn.traces[0].staleImageUrl as string,
    });
    assert.equal(stale.statusCode, 200);
    assert.match(stale.headers['content-type'] as string, /image\/png/);
  } finally {
    await ctx.app.close();
  }
});

test('RACE: starting a new selection invalidates an in-flight edit', async () => {
  const ctx = await createTestContext(DELAYED);
  try {
    const doc = await uploadDocument(ctx.app, await makeTwoCupsPng());
    const before = await getDocument(ctx.app, doc.id);
    const turnResponse = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/turns`,
      payload: { message: '把背景改成紫色' },
    });
    const turnId = turnResponse.json().turnId;
    await waitForRunningTool(ctx, doc.id, turnId, 'edit_image');

    const touched = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/canvas/selection-touch`,
    });
    assert.equal(touched.statusCode, 200);
    assert.equal(touched.json().rev, before.rev + 2); // new turn + selection touch

    const turn = await waitForTurnEnd(ctx.app, doc.id, turnId);
    const done = await getDocument(ctx.app, doc.id);
    assert.equal(turn.traces[0].status, 'stale');
    assert.equal(turn.traces[0].result.stale, true);
    assert.equal(done.versions.length, 1);
    assert.equal(done.previewDraft, null);
    assert.equal(
      Object.values(ctx.bundle.store.docs.get(doc.id)!.drafts).filter((d) => !d.accepted && !d.discarded).length,
      0,
    );
  } finally {
    await ctx.app.close();
  }
});

test('RACE: an adopted draft is re-checked against its snapshot at acceptance time', async () => {
  const ctx = await createTestContext(DELAYED);
  try {
    const doc = await uploadDocument(ctx.app, await makeTwoCupsPng());
    await runTurn(ctx.app, doc.id, '生成一张测试图');
    const withDraft = await getDocument(ctx.app, doc.id);
    assert.ok(withDraft.previewDraft);
    const draftId = withDraft.previewDraft.id;
    const revAtDraft = withDraft.previewDraft.snapshot.rev;

    // A user-side version switch bumps the revision; the draft preview disappears.
    const switched = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/canvas/switch-version`,
      payload: { versionId: doc.currentVersionId },
    });
    assert.equal(switched.statusCode, 200);
    assert.equal(switched.json().document.rev, revAtDraft + 1);
    assert.equal(switched.json().document.previewDraft, null);

    const accept = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/drafts/${draftId}/accept`,
    });
    assert.equal(accept.statusCode, 409);
    assert.equal(accept.json().code, 'STALE_SNAPSHOT');
    const after = await getDocument(ctx.app, doc.id);
    assert.equal(after.versions.length, 1, 'a stale draft cannot create a version');
    assert.equal(after.previewDraft, null);
    assert.equal(ctx.bundle.store.docs.get(doc.id)!.drafts[draftId]!.stale, true);
  } finally {
    await ctx.app.close();
  }
});

test('RACE: a new user request supersedes an in-flight turn; the old turn cannot execute later tools', async () => {
  const ctx = await createTestContext(DELAYED);
  try {
    const doc = await uploadDocument(ctx.app, await makeTwoCupsPng());

    const first = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/turns`,
      payload: { message: '把背景改成红色' },
    });
    const firstTurnId = first.json().turnId;
    await waitForRunningTool(ctx, doc.id, firstTurnId, 'edit_image');

    const second = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/turns`,
      payload: { message: '生成一张测试图' },
    });
    assert.equal(second.statusCode, 200);
    const secondTurnId = second.json().turnId;

    const firstTurn = await waitForTurnEnd(ctx.app, doc.id, firstTurnId);
    await waitForTurnEnd(ctx.app, doc.id, secondTurnId);
    const docAfter = await getDocument(ctx.app, doc.id);

    const firstTrace = firstTurn.traces.find((t: { name: string }) => t.name === 'edit_image');
    assert.equal(firstTrace.status, 'stale');
    assert.equal(firstTrace.result.stale, true);
    assert.equal(firstTurn.traces.length, 1, 'superseded turn must not take further tool steps');

    const secondTurn = docAfter.turns.find((t: { id: string }) => t.id === secondTurnId);
    assert.equal(secondTurn.traces[0].status, 'ok');
    assert.ok(docAfter.previewDraft, 'the replacement turn should own the preview');
    assert.equal(docAfter.previewDraft.snapshot.rev, secondTurn.rev);
    assert.equal(docAfter.versions.length, 1);
    const pending = Object.values(ctx.bundle.store.docs.get(doc.id)!.drafts).filter(
      (d) => !d.accepted && !d.discarded,
    );
    assert.equal(pending.length, 1, 'only the replacement turn produced a pending draft');
    assert.equal(pending[0]!.snapshot.rev, secondTurn.rev);
  } finally {
    await ctx.app.close();
  }
});

test('RACE: switching documents is a user-side operation that bumps the old document revision', async () => {
  const ctx = await createTestContext(DELAYED);
  try {
    const doc = await uploadDocument(ctx.app, await makeTwoCupsPng());
    const before = await getDocument(ctx.app, doc.id);
    const turnResponse = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/turns`,
      payload: { message: '把背景改成橙色' },
    });
    const turnId = turnResponse.json().turnId;
    await waitForRunningTool(ctx, doc.id, turnId, 'edit_image');

    const switchedAway = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/canvas/document-switch`,
    });
    assert.equal(switchedAway.statusCode, 200);
    assert.equal(switchedAway.json().document.rev, before.rev + 2); // new turn + document switch

    const turn = await waitForTurnEnd(ctx.app, doc.id, turnId);
    const done = await getDocument(ctx.app, doc.id);
    assert.equal(turn.traces[0].status, 'stale');
    assert.equal(done.versions.length, 1);
    assert.equal(done.previewDraft, null);
  } finally {
    await ctx.app.close();
  }
});
