import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTestContext,
  getDocument,
  makeSelectionPayload,
  makeTwoCupsPng,
  runTurn,
  uploadDocument,
} from './helpers.ts';

async function acceptPreview(
  ctx: Awaited<ReturnType<typeof createTestContext>>,
  docId: string,
): Promise<string> {
  const doc = await getDocument(ctx.app, docId);
  assert.ok(doc.previewDraft, 'expected a preview draft');
  const response = await ctx.app.inject({
    method: 'POST',
    url: `/api/documents/${docId}/drafts/${doc.previewDraft.id}/accept`,
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json().versionId;
}

test('Agent switch_version in the same turn refreshes binding + snapshot without bumping the external revision', async () => {
  const ctx = await createTestContext();
  try {
    const doc = await uploadDocument(ctx.app, await makeTwoCupsPng());
    await runTurn(ctx.app, doc.id, '生成一张测试图');
    const v2 = await acceptPreview(ctx, doc.id);
    await runTurn(ctx.app, doc.id, '把背景改成浅蓝色');
    const v3 = await acceptPreview(ctx, doc.id);
    assert.equal((await getDocument(ctx.app, doc.id)).currentVersionId, v3);

    const beforeTurn = await getDocument(ctx.app, doc.id);
    const { turn, document } = await runTurn(ctx.app, doc.id, '切回上一版，再把背景改成黄色');

    assert.deepEqual(
      turn.traces.map((t: { name: string }) => t.name),
      ['switch_version', 'edit_image'],
    );
    assert.equal(turn.traces[0].status, 'ok');
    assert.equal(turn.traces[0].result.switched, true);
    assert.equal(turn.traces[0].result.version_id, v2);
    assert.equal(turn.traces[1].status, 'ok', JSON.stringify(turn.traces[1].result));
    assert.equal(turn.traces[1].result.stale, undefined);
    assert.equal(turn.traces[1].versionId, v2);

    // Agent-internal switch_version did NOT bump the user-side revision.
    assert.equal(document.rev, beforeTurn.rev + 1, 'only the new-turn bump is allowed');
    assert.equal(turn.rev, document.rev);
    assert.equal(document.currentVersionId, v2);
    assert.equal(turn.boundVersionId, v2);
    assert.ok(document.previewDraft, 'the edit after switch_version must yield a valid preview');
    assert.equal(document.previewDraft.baseVersionId, v2);
    assert.equal(document.previewDraft.snapshot.versionId, v2);
    assert.equal(document.previewDraft.snapshot.rev, document.rev);
    assert.equal(document.previewDraft.snapshot.selectionId, null);

    // A user-side switch DOES bump the revision externally.
    const revBeforeSwitch = document.rev;
    const switched = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/canvas/switch-version`,
      payload: { versionId: v3 },
    });
    assert.equal(switched.statusCode, 200);
    assert.equal(switched.json().document.rev, revBeforeSwitch + 1);
    assert.equal(switched.json().document.currentVersionId, v3);
    // That user switch invalidated the preview from the agent turn.
    assert.equal(switched.json().document.previewDraft, null);

    // Switch back and accept the draft? The snapshot was invalidated by the
    // external bump, so the old draft can never be adopted even after switching back.
    const back = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/canvas/switch-version`,
      payload: { versionId: v2 },
    });
    assert.equal(back.json().document.rev, revBeforeSwitch + 2);
    assert.equal(back.json().document.previewDraft, null);
    const staleAccept = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/drafts/${document.previewDraft.id}/accept`,
    });
    assert.equal(staleAccept.statusCode, 409);
    assert.equal(staleAccept.json().code, 'STALE_SNAPSHOT');
    assert.equal((await getDocument(ctx.app, doc.id)).versions.length, 3);

    // Fresh turn after switching back: edit_image on the bound v2 is valid again.
    const { document: after } = await runTurn(ctx.app, doc.id, '把背景改成浅绿色');
    assert.ok(after.previewDraft, 'a new snapshot should produce a fresh preview');
    assert.equal(after.previewDraft.baseVersionId, v2);
    const v4 = await acceptPreview(ctx, doc.id);
    const finalDoc = await getDocument(ctx.app, doc.id);
    assert.equal(finalDoc.currentVersionId, v4);
    const v4Version = finalDoc.versions.find((v: { id: string }) => v.id === v4);
    assert.equal(v4Version.parentId, v2);
    // The old branch (v3) is preserved when a new branch is adopted from v2.
    assert.ok(finalDoc.versions.find((v: { id: string }) => v.id === v3));
    const v2Version = finalDoc.versions.find((v: { id: string }) => v.id === v2);
    assert.equal(v2Version.activeChildId, v4);

    // Undo goes to the parent, redo walks the active child.
    const undone = await ctx.app.inject({ method: 'POST', url: `/api/documents/${doc.id}/undo` });
    assert.equal(undone.json().document.currentVersionId, v2);
    const redone = await ctx.app.inject({ method: 'POST', url: `/api/documents/${doc.id}/redo` });
    assert.equal(redone.json().document.currentVersionId, v4);
  } finally {
    await ctx.app.close();
  }
});

test('Agent switch_version clears a selection that belongs to the old version before the next edit', async () => {
  const ctx = await createTestContext();
  try {
    const upload = await makeTwoCupsPng();
    const doc = await uploadDocument(ctx.app, upload);
    await runTurn(ctx.app, doc.id, '生成一张测试图');
    const v2 = await acceptPreview(ctx, doc.id);

    const current = await getDocument(ctx.app, doc.id);
    const version = current.versions.find((v: { id: string }) => v.id === current.currentVersionId);
    const payload = await makeSelectionPayload(
      (await ctx.app.inject({ method: 'GET', url: `/api/images/versions/${version.id}` })).rawPayload,
      version.width,
      version.height,
    );
    const selectionResponse = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/selections`,
      payload: {
        baseVersionId: version.id,
        revision: current.rev,
        versionId: version.id,
        maskPng: payload.maskPng.toString('base64'),
        annotatedPng: payload.annotatedPng.toString('base64'),
        bbox: payload.bbox,
      },
    });
    assert.equal(selectionResponse.statusCode, 200);
    const selectionId = selectionResponse.json().selection.id;

    const { turn, document } = await runTurn(ctx.app, doc.id, '切回上一版，再把背景改成黄色');
    assert.equal(turn.traces[0].name, 'switch_version');
    assert.equal(turn.traces[0].result.selection_id, null);
    assert.equal(document.currentVersionId, doc.currentVersionId);
    assert.equal(document.currentSelectionId, null);
    assert.equal(turn.boundSelectionId, null);
    assert.equal(turn.boundVersionId, doc.currentVersionId);
    assert.ok(document.previewDraft);
    assert.equal(document.previewDraft.snapshot.selectionId, null);
    // The old selection record is still there, but it is not bound to the turn/version.
    assert.ok(document.versions.find((v: { id: string }) => v.id === v2));
    void selectionId;
  } finally {
    await ctx.app.close();
  }
});
