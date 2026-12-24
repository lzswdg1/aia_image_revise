import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestContext, getDocument, runTurn } from './helpers.ts';

test('blank document: chat generate_image creates the first root version without an upload', async () => {
  const ctx = await createTestContext();
  try {
    // No dataBase64 → blank document (the UI opens one so the chat is usable).
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/documents',
      payload: { name: '空白对话' },
    });
    assert.equal(created.statusCode, 200, created.body);
    const doc = created.json().document;
    assert.equal(doc.versions.length, 0);
    assert.equal(doc.currentVersionId, null);
    assert.equal(doc.rev, 0);

    const first = await runTurn(ctx.app, doc.id, '生成一张抽象风景图');
    assert.equal(first.turn.status, 'done');
    assert.equal(first.turn.boundVersionId, null);
    assert.deepEqual(
      first.turn.traces.map((trace: { name: string }) => trace.name),
      ['generate_image'],
    );
    assert.equal(first.turn.traces[0].status, 'ok');
    assert.ok(first.document.previewDraft, 'first generated candidate should be a preview');
    assert.equal(first.document.previewDraft.baseVersionId, null);
    assert.equal(first.document.versions.length, 0, 'adoption is still required before a version exists');

    const accepted = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/drafts/${first.document.previewDraft.id}/accept`,
    });
    assert.equal(accepted.statusCode, 200, accepted.body);
    const after = accepted.json().document;
    assert.equal(after.versions.length, 1);
    const root = after.versions[0];
    assert.equal(root.parentId, null);
    assert.equal(root.kind, 'generated');
    assert.equal(after.currentVersionId, root.id);
    assert.equal(after.canUndo, false);
    assert.equal(after.turns[0].boundVersionId, null);
    assert.equal((await getDocument(ctx.app, doc.id)).currentVersionId, root.id);

    // The root generated version can then be edited through the normal path.
    const second = await runTurn(ctx.app, doc.id, '把背景换成浅黄色');
    assert.equal(second.turn.boundVersionId, root.id);
    assert.deepEqual(
      second.turn.traces.map((trace: { name: string }) => trace.name),
      ['edit_image'],
    );
    assert.equal(second.turn.traces[0].status, 'ok');
    assert.ok(second.document.previewDraft);
    assert.equal(second.document.previewDraft.baseVersionId, root.id);
  } finally {
    await ctx.app.close();
  }
});
