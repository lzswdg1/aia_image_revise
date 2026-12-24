import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  RIGHT_CUP_RECT,
  createTestContext,
  getDocument,
  makeSelectionPayload,
  makeTwoCupsPng,
  runTurn,
  uploadDocument,
} from './helpers.ts';

async function commitRectSelection(ctx: Awaited<ReturnType<typeof createTestContext>>, docId: string) {
  const doc = await getDocument(ctx.app, docId);
  const version = doc.versions.find((v: { id: string }) => v.id === doc.currentVersionId);
  const source = (
    await ctx.app.inject({ method: 'GET', url: `/api/images/versions/${version.id}` })
  ).rawPayload;
  const payload = await makeSelectionPayload(source, version.width, version.height);
  const response = await ctx.app.inject({
    method: 'POST',
    url: `/api/documents/${docId}/selections`,
    payload: {
      baseVersionId: version.id,
      revision: doc.rev,
      versionId: version.id,
      maskPng: payload.maskPng.toString('base64'),
      annotatedPng: payload.annotatedPng.toString('base64'),
      bbox: payload.bbox,
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}

test('selection API: mask validation, bbox, revision bump, and clearing', async () => {
  const ctx = await createTestContext();
  try {
    const png = await makeTwoCupsPng();
    const doc = await uploadDocument(ctx.app, png);
    const version = doc.versions[0];
    const source = png;
    const payload = await makeSelectionPayload(source, 1024, 768);

    const before = await getDocument(ctx.app, doc.id);
    const ok = await commitRectSelection(ctx, doc.id);
    assert.equal(ok.selection.versionId, version.id);
    assert.equal(ok.selection.width, 1024);
    assert.equal(ok.selection.height, 768);
    assert.equal(ok.selection.whitePixels, (RIGHT_CUP_RECT.x1 - RIGHT_CUP_RECT.x0) * (RIGHT_CUP_RECT.y1 - RIGHT_CUP_RECT.y0));
    assert.ok(Math.abs(ok.selection.bbox.x0 - 660 / 1024) < 1e-9);
    assert.ok(Math.abs(ok.selection.bbox.y1 - 520 / 768) < 1e-9);
    assert.ok(ok.selection.whitePixels > 0);
    assert.equal(ok.document.rev, before.rev + 1);
    assert.equal(ok.document.currentSelectionId, ok.selection.id);

    const maskResponse = await ctx.app.inject({
      method: 'GET',
      url: `/api/images/selections/${ok.selection.id}/mask`,
    });
    assert.equal(maskResponse.statusCode, 200);
    assert.match(maskResponse.headers['content-type'] as string, /image\/png/);
    const maskMeta = await sharp(maskResponse.rawPayload).metadata();
    assert.equal(maskMeta.width, 1024);
    assert.equal(maskMeta.height, 768);

    const revAfterGood = ok.document.rev;

    // All-black mask → 400 MASK_EMPTY, revision unchanged.
    const blackSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768"><rect width="100%" height="100%" fill="#000"/></svg>`;
    const black = await sharp(Buffer.from(blackSvg)).png().toBuffer();
    const empty = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/selections`,
      payload: {
        baseVersionId: version.id,
        revision: revAfterGood,
        versionId: version.id,
        maskPng: black.toString('base64'),
        annotatedPng: black.toString('base64'),
      },
    });
    assert.equal(empty.statusCode, 400);
    assert.equal(empty.json().code, 'MASK_EMPTY');
    assert.equal((await getDocument(ctx.app, doc.id)).rev, revAfterGood);

    // Wrong dimensions → 400 MASK_SIZE_MISMATCH.
    const small = await sharp(
      Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="#fff"/></svg>`),
    )
      .png()
      .toBuffer();
    const wrong = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/selections`,
      payload: {
        baseVersionId: version.id,
        revision: revAfterGood,
        versionId: version.id,
        maskPng: small.toString('base64'),
        annotatedPng: black.toString('base64'),
      },
    });
    assert.equal(wrong.statusCode, 400);
    assert.equal(wrong.json().code, 'MASK_SIZE_MISMATCH');

    // Selection from a non-current version is rejected.
    const other = await uploadDocument(ctx.app, png, 'other.png');
    const mismatch = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${other.id}/selections`,
      payload: {
        baseVersionId: version.id,
        revision: 0,
        versionId: version.id,
        maskPng: payload.maskPng.toString('base64'),
        annotatedPng: payload.annotatedPng.toString('base64'),
      },
    });
    assert.equal(mismatch.statusCode, 404);

    const cleared = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/documents/${doc.id}/selection`,
    });
    assert.equal(cleared.statusCode, 200);
    assert.equal(cleared.json().document.currentSelectionId, null);
    assert.equal(cleared.json().document.rev, revAfterGood + 1);
  } finally {
    await ctx.app.close();
  }
});

test('with a confirmed selection the fixture Agent calls edit_region; adoption preserves pixels outside the mask', async () => {
  const ctx = await createTestContext();
  try {
    const png = await makeTwoCupsPng();
    const doc = await uploadDocument(ctx.app, png);
    const committed = await commitRectSelection(ctx, doc.id);
    const sel = committed.selection;

    const { turn, document } = await runTurn(ctx.app, doc.id, '把杯子的颜色改成红色');
    assert.deepEqual(turn.traces.map((t: { name: string }) => t.name), ['edit_region']);
    const trace = turn.traces[0];
    assert.equal(trace.status, 'ok');
    assert.equal(trace.hasSelection, true);
    assert.equal(trace.selectionId, sel.id);
    assert.equal(trace.versionId, doc.currentVersionId);
    assert.equal(trace.args.selection_id, sel.id);
    assert.ok(trace.durationMs >= 0);
    assert.equal(typeof trace.startedAt, 'string');
    assert.equal(trace.result.fixture, true);
    assert.equal(trace.result.backend, 'fixture');
    assert.ok(document.previewDraft);
    assert.equal(document.previewDraft.snapshot.selectionId, sel.id);
    assert.equal(document.previewDraft.kind, 'edit_region');

    const accepted = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/drafts/${document.previewDraft.id}/accept`,
    });
    assert.equal(accepted.statusCode, 200, accepted.body);
    const after = accepted.json().document;
    assert.equal(after.versions.length, 2);
    const v2 = after.versions.find((v: { id: string }) => v.id === after.currentVersionId);
    assert.equal(v2.kind, 'region_edit');
    assert.equal(v2.parentId, doc.currentVersionId);
    assert.equal(after.currentSelectionId, null);
    assert.equal(after.versions.length, 2);

    const originalRaw = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const editedRaw = await sharp(
      (await ctx.app.inject({ method: 'GET', url: `/api/images/versions/${v2.id}` })).rawPayload,
    )
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    assert.equal(editedRaw.info.width, originalRaw.info.width);
    assert.equal(editedRaw.info.height, originalRaw.info.height);
    let changed = 0;
    let changedOutside = 0;
    for (let y = 0; y < editedRaw.info.height; y++) {
      for (let x = 0; x < editedRaw.info.width; x++) {
        const i = (y * editedRaw.info.width + x) * editedRaw.info.channels;
        const differs =
          editedRaw.data[i] !== originalRaw.data[i] ||
          editedRaw.data[i + 1] !== originalRaw.data[i + 1] ||
          editedRaw.data[i + 2] !== originalRaw.data[i + 2];
        if (!differs) continue;
        changed++;
        const inside =
          x >= RIGHT_CUP_RECT.x0 && x < RIGHT_CUP_RECT.x1 && y >= RIGHT_CUP_RECT.y0 && y < RIGHT_CUP_RECT.y1;
        if (!inside) changedOutside++;
      }
    }
    assert.ok(changed > 1000, 'fixture should visibly modify the masked region');
    assert.equal(changedOutside, 0, 'hard-mask fixture must not touch pixels outside the mask');
  } finally {
    await ctx.app.close();
  }
});

test('ambiguous "把杯子改红" → inspect_image first → clarification, no edit until selection exists', async () => {
  const ctx = await createTestContext();
  try {
    const doc = await uploadDocument(ctx.app, await makeTwoCupsPng());
    const { turn, document } = await runTurn(ctx.app, doc.id, '把杯子改红');
    assert.deepEqual(turn.traces.map((t: { name: string }) => t.name), ['inspect_image']);
    const inspect = turn.traces[0];
    assert.equal(inspect.status, 'ok');
    assert.equal(inspect.result.match_count, 2);
    assert.equal(inspect.result.uncertain, false);
    assert.equal((inspect.result.candidates as unknown[]).length, 2);
    assert.match(turn.assistantText, /2 个候选/);
    assert.match(turn.assistantText, /请告诉/);
    assert.equal(document.versions.length, 1, 'clarification stage must not create a version');
    assert.equal(document.previewDraft, null, 'clarification stage must not create a preview');
    assert.equal(turn.steps, 2, 'one inspect step + one clarification message');

    await commitRectSelection(ctx, doc.id);
    const second = await runTurn(ctx.app, doc.id, '把杯子改红');
    assert.deepEqual(second.turn.traces.map((t: { name: string }) => t.name), ['edit_region']);
    assert.ok(second.document.previewDraft);
  } finally {
    await ctx.app.close();
  }
});

test('selection API rejects stale revision or old baseVersionId with 409 before any write', async () => {
  const ctx = await createTestContext();
  try {
    const png = await makeTwoCupsPng();
    const doc = await uploadDocument(ctx.app, png);
    const version = doc.versions[0];
    const payload = await makeSelectionPayload(png, 1024, 768);

    const post = (extra: Record<string, unknown>) =>
      ctx.app.inject({
        method: 'POST',
        url: `/api/documents/${doc.id}/selections`,
        payload: {
          baseVersionId: version.id,
          versionId: version.id,
          maskPng: payload.maskPng.toString('base64'),
          annotatedPng: payload.annotatedPng.toString('base64'),
          bbox: payload.bbox,
          ...extra,
        },
      });

    // The revision is required by the new base-version/revision guard.
    const missingRevision = await post({});
    assert.equal(missingRevision.statusCode, 400);
    assert.equal(missingRevision.json().code, 'REVISION_REQUIRED');

    // Starting to edit a selection bumps rev; a payload from the old rev is stale.
    const touched = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/canvas/selection-touch`,
    });
    assert.equal(touched.statusCode, 200);
    const touchedDoc = touched.json().document;
    const staleRevision = await post({ revision: doc.rev });
    assert.equal(staleRevision.statusCode, 409);
    assert.equal(staleRevision.json().code, 'REVISION_MISMATCH');
    assert.equal(staleRevision.json().currentRevision, touchedDoc.rev);
    let state = ctx.bundle.store.docs.get(doc.id)!;
    assert.equal(Object.keys(state.selections).length, 0);
    assert.equal(state.currentSelectionId, null);
    assert.equal(state.rev, touchedDoc.rev);

    // Adopt a generated child; the old base version is no longer active.
    const gen = await runTurn(ctx.app, doc.id, '生成一张测试图');
    assert.ok(gen.document.previewDraft);
    const accepted = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/drafts/${gen.document.previewDraft.id}/accept`,
    });
    assert.equal(accepted.statusCode, 200, accepted.body);
    const afterAccept = accepted.json().document;
    const v2 = afterAccept.currentVersionId;
    assert.notEqual(v2, version.id);

    const oldBase = await post({ revision: afterAccept.rev });
    assert.equal(oldBase.statusCode, 409);
    assert.equal(oldBase.json().code, 'BASE_VERSION_MISMATCH');
    assert.equal(oldBase.json().currentVersionId, v2);
    state = ctx.bundle.store.docs.get(doc.id)!;
    assert.equal(state.currentVersionId, v2);
    assert.equal(Object.keys(state.selections).length, 0);
    assert.equal(state.currentSelectionId, null);
    assert.equal(state.rev, afterAccept.rev);

    // The same current baseVersionId with the current revision is accepted.
    const v2Version = afterAccept.versions.find((v: { id: string }) => v.id === v2);
    const v2Png = (
      await ctx.app.inject({ method: 'GET', url: v2Version.imageUrl })
    ).rawPayload;
    const payload2 = await makeSelectionPayload(v2Png, v2Version.width, v2Version.height);
    const ok = await ctx.app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/selections`,
      payload: {
        baseVersionId: v2,
        versionId: v2,
        revision: afterAccept.rev,
        maskPng: payload2.maskPng.toString('base64'),
        annotatedPng: payload2.annotatedPng.toString('base64'),
        bbox: payload2.bbox,
      },
    });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().selection.versionId, v2);
    assert.equal((await getDocument(ctx.app, doc.id)).currentSelectionId, ok.json().selection.id);
  } finally {
    await ctx.app.close();
  }
});
