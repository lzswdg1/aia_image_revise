import test from 'node:test';
import assert from 'node:assert/strict';
import { findRootVersion, getCompareTarget } from '../web/src/lib/version-tree.ts';
import type { PublicVersion } from '../web/src/types.ts';

function version(id: string, parentId: string | null): PublicVersion {
  return {
    id,
    parentId,
    activeChildId: null,
    kind: 'edited',
    label: id,
    width: 1024,
    height: 768,
    createdAt: '2026-12-24T00:00:00.000Z',
    imageUrl: `/api/images/versions/${id}`,
    depth: 0,
  };
}

test('原图对比 targets the chain root, not the direct parent', () => {
  const versions = [
    version('v_root', null),
    version('v2', 'v_root'),
    version('v3', 'v2'),
    version('v4', 'v3'),
    version('branch', 'v_root'),
  ];
  assert.equal(findRootVersion(versions, 'v4')?.id, 'v_root');
  assert.equal(findRootVersion(versions, 'v3')?.id, 'v_root');
  assert.equal(findRootVersion(versions, 'branch')?.id, 'v_root');
  assert.equal(findRootVersion(versions, 'v_root')?.id, 'v_root');
  assert.equal(findRootVersion(versions, 'missing'), null);
  assert.equal(findRootVersion(versions, null), null);

  // Compare target is the root for any non-root version; root itself has none.
  assert.equal(getCompareTarget(versions, 'v4')?.id, 'v_root');
  assert.equal(getCompareTarget(versions, 'v2')?.id, 'v_root');
  assert.equal(getCompareTarget(versions, 'branch')?.id, 'v_root');
  assert.equal(getCompareTarget(versions, 'v_root'), null);
  assert.equal(getCompareTarget(versions, null), null);
});
