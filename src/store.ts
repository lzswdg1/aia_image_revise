import fs from 'node:fs';
import path from 'node:path';
import type {
  DocumentState,
  Draft,
  PublicDocument,
  PublicTurn,
  PublicVersion,
  Selection,
  Turn,
  Version,
} from './types.ts';

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** In-memory state plus the on-disk image assets. State is intentionally session-scoped. */
export class Store {
  readonly docs = new Map<string, DocumentState>();
  readonly dataDir: string;
  readonly dirs: {
    versions: string;
    masks: string;
    annotated: string;
    drafts: string;
    stale: string;
    uploads: string;
  };

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.dirs = {
      versions: path.join(dataDir, 'versions'),
      masks: path.join(dataDir, 'masks'),
      annotated: path.join(dataDir, 'annotated'),
      drafts: path.join(dataDir, 'drafts'),
      stale: path.join(dataDir, 'stale'),
      uploads: path.join(dataDir, 'uploads'),
    };
    for (const dir of Object.values(this.dirs)) fs.mkdirSync(dir, { recursive: true });
  }

  createDocument(
    name: string,
    initial?: { width: number; height: number; png: Buffer },
  ): DocumentState {
    const docId = newId('doc');
    const doc: DocumentState = {
      id: docId,
      name,
      createdAt: nowIso(),
      rev: 0,
      currentVersionId: null,
      versionOrder: [],
      versions: {},
      selections: {},
      currentSelectionId: null,
      drafts: {},
      turns: [],
      activeTurnId: null,
    };
    if (initial) {
      const versionId = newId('v');
      const version: Version = {
        id: versionId,
        documentId: docId,
        parentId: null,
        activeChildId: null,
        kind: 'upload',
        label: '上传原图',
        width: initial.width,
        height: initial.height,
        createdAt: nowIso(),
      };
      this.writeVersionImage(versionId, initial.png);
      doc.currentVersionId = versionId;
      doc.versionOrder.push(versionId);
      doc.versions[versionId] = version;
    }
    this.docs.set(docId, doc);
    return doc;
  }

  writeVersionImage(versionId: string, png: Buffer): void {
    fs.writeFileSync(path.join(this.dirs.versions, `${versionId}.png`), png);
  }
  versionImagePath(versionId: string): string {
    return path.join(this.dirs.versions, `${versionId}.png`);
  }
  maskPath(selectionId: string): string {
    return path.join(this.dirs.masks, `${selectionId}.png`);
  }
  annotatedPath(selectionId: string): string {
    return path.join(this.dirs.annotated, `${selectionId}.png`);
  }
  draftImagePath(draftId: string): string {
    return path.join(this.dirs.drafts, `${draftId}.png`);
  }
  staleImagePath(traceId: string): string {
    return path.join(this.dirs.stale, `${traceId}.png`);
  }

  addVersion(doc: DocumentState, baseVersionId: string | null, fields: {
    kind: Version['kind'];
    label: string;
    prompt?: string;
    width: number;
    height: number;
    png: Buffer;
    originDraftId?: string;
  }): Version {
    // null baseVersionId is the first accepted generate_image in a blank
    // document: it becomes the root version (initial upload or first generated).
    const parent = baseVersionId ? doc.versions[baseVersionId] : null;
    if (baseVersionId && !parent) throw new Error(`base version ${baseVersionId} not found`);
    const id = newId('v');
    const version: Version = {
      id,
      documentId: doc.id,
      parentId: baseVersionId,
      activeChildId: null,
      kind: fields.kind,
      label: fields.label,
      prompt: fields.prompt,
      width: fields.width,
      height: fields.height,
      createdAt: nowIso(),
      originDraftId: fields.originDraftId,
    };
    this.writeVersionImage(id, fields.png);
    doc.versions[id] = version;
    doc.versionOrder.push(id);
    // Re-point the redo branch. Any previous active child remains in the tree.
    if (parent) parent.activeChildId = id;
    return version;
  }

  publicVersion(doc: DocumentState, version: Version): PublicVersion {
    return {
      ...version,
      imageUrl: `/api/images/versions/${version.id}`,
      depth: this.depthOf(doc, version.id),
    };
  }

  depthOf(doc: DocumentState, versionId: string): number {
    let depth = 0;
    let cursor: Version | undefined = doc.versions[versionId];
    while (cursor?.parentId) {
      depth++;
      cursor = doc.versions[cursor.parentId];
      if (depth > 1000) break;
    }
    return depth;
  }

  publicSelection(doc: DocumentState, sel: Selection) {
    return {
      ...sel,
      maskUrl: `/api/images/selections/${sel.id}/mask`,
      annotatedUrl: `/api/images/selections/${sel.id}/annotated`,
    };
  }

  currentPreviewDraft(doc: DocumentState): Draft | null {
    const candidates = Object.values(doc.drafts).filter(
      (d) =>
        !d.accepted &&
        !d.discarded &&
        !d.stale &&
        d.snapshot.rev === doc.rev &&
        d.snapshot.versionId === doc.currentVersionId &&
        d.snapshot.selectionId === doc.currentSelectionId,
    );
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return candidates[candidates.length - 1]!;
  }

  publicTurn(turn: Turn): PublicTurn {
    const { messages: _messages, ...rest } = turn;
    return {
      ...rest,
      traces: turn.traces.map((trace) => {
        const result = trace.result as { previewUrl?: string; draft_id?: string } | undefined;
        return {
          ...trace,
          resultPreview: result?.previewUrl ?? undefined,
        };
      }),
    };
  }

  publicDocument(doc: DocumentState): PublicDocument {
    const current = doc.currentVersionId ? doc.versions[doc.currentVersionId] : undefined;
    const sel = doc.currentSelectionId ? doc.selections[doc.currentSelectionId] : undefined;
    const preview = this.currentPreviewDraft(doc);
    return {
      id: doc.id,
      name: doc.name,
      createdAt: doc.createdAt,
      rev: doc.rev,
      currentVersionId: doc.currentVersionId,
      currentSelectionId: doc.currentSelectionId,
      currentSelection:
        sel && current && sel.versionId === current.id ? this.publicSelection(doc, sel) : null,
      previewDraft: preview
        ? { ...preview, imageUrl: `/api/images/drafts/${preview.id}` }
        : null,
      versions: doc.versionOrder.map((id) => this.publicVersion(doc, doc.versions[id]!)),
      canUndo: Boolean(current?.parentId),
      canRedo: Boolean(current?.activeChildId),
      activeTurnId: doc.activeTurnId,
      turns: doc.turns.map((t) => this.publicTurn(t)),
    };
  }

  findVersionInDoc(doc: DocumentState, versionId: string): Version | undefined {
    return doc.versions[versionId];
  }
}
