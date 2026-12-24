/** Minimal shape needed for version-chain traversal (PublicVersion satisfies it). */
export interface VersionNode {
  id: string;
  parentId: string | null;
}

/** Walk parentId links to the root of the current version chain. */
export function findRootVersion<T extends VersionNode>(
  versions: T[],
  versionId: string | null,
): T | null {
  if (!versionId) return null;
  const byId = new Map(versions.map((version) => [version.id, version]));
  let current = byId.get(versionId) ?? null;
  const visited = new Set<string>();
  while (current?.parentId) {
    if (visited.has(current.id)) break;
    visited.add(current.id);
    const parent = byId.get(current.parentId);
    if (!parent) break;
    current = parent;
  }
  return current;
}

/**
 * "原图对比" target: the root of the chain (initial upload or first generated
 * version), never the direct parent. Returns null when the current version is
 * itself the root (there is nothing earlier to compare against).
 */
export function getCompareTarget<T extends VersionNode>(
  versions: T[],
  currentVersionId: string | null,
): T | null {
  const current = currentVersionId
    ? versions.find((version) => version.id === currentVersionId) ?? null
    : null;
  const root = findRootVersion(versions, currentVersionId);
  return root && current && root.id !== current.id ? root : null;
}
