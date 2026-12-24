export interface BBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface PublicVersion {
  id: string;
  parentId: string | null;
  activeChildId: string | null;
  kind: 'upload' | 'generated' | 'edited' | 'region_edit' | 'erased';
  label: string;
  prompt?: string;
  width: number;
  height: number;
  createdAt: string;
  imageUrl: string;
  depth: number;
}

export interface SelectionInfo {
  id: string;
  documentId: string;
  versionId: string;
  bbox: BBox;
  width: number;
  height: number;
  whitePixels: number;
  createdAt: string;
  maskUrl: string;
  annotatedUrl: string;
}

export interface DraftInfo {
  id: string;
  documentId: string;
  baseVersionId: string | null;
  prompt: string;
  kind: 'generate' | 'edit' | 'edit_region' | 'remove';
  width: number;
  height: number;
  createdAt: string;
  snapshot: { documentId: string; rev: number; versionId: string | null; selectionId: string | null; requestId: string };
  imageUrl: string;
}

export interface Trace {
  id: string;
  turnId: string;
  toolCallId: string;
  step: number;
  name: string;
  args: Record<string, unknown>;
  status: 'running' | 'ok' | 'error' | 'stale';
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  versionId?: string | null;
  selectionId?: string | null;
  hasSelection?: boolean;
  result?: Record<string, unknown> | null;
  error?: string;
  staleImageUrl?: string;
  draftId?: string;
  resultPreview?: string;
}

export interface PublicTurn {
  id: string;
  userText: string;
  createdAt: string;
  status: 'running' | 'done' | 'error';
  boundVersionId: string;
  boundSelectionId: string | null;
  rev: number;
  requestId: string;
  assistantText: string;
  error?: string;
  steps: number;
  traces: Trace[];
}

export interface PublicDocument {
  id: string;
  name: string;
  createdAt: string;
  rev: number;
  currentVersionId: string | null;
  currentSelectionId: string | null;
  currentSelection: SelectionInfo | null;
  previewDraft: (DraftInfo & { imageUrl: string }) | null;
  versions: PublicVersion[];
  canUndo: boolean;
  canRedo: boolean;
  activeTurnId: string | null;
  turns: PublicTurn[];
}

export interface Health {
  ok: boolean;
  llm: {
    provider: string;
    model: string;
    baseURL: string | null;
    configured: boolean;
    fixture: boolean;
    orchestrator: string;
  };
  image: {
    backend: string;
    model: string;
    configured: boolean;
    fixture: boolean;
    selectionMode: string;
    baseUrl?: string | null;
    transport?: 'interactions' | 'generate_content';
  };
  maxToolSteps: number;
  documents: number;
}

export interface DocumentSummary {
  id: string;
  name: string;
  createdAt: string;
  currentVersionId: string | null;
  versions: number;
}

export type CanvasView = 'current' | 'draft' | 'compare';

export interface TraceFocusImage {
  url: string;
  label: string;
}
