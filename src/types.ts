/** Shared server-side types for the Gemini-style image Agent PoC. */

export type SelectionMode = 'binary_mask' | 'visual_prompt';

export interface BBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface Version {
  id: string;
  documentId: string;
  parentId: string | null;
  activeChildId: string | null;
  kind: 'upload' | 'generated' | 'edited' | 'region_edit' | 'erased';
  label: string;
  prompt?: string;
  width: number;
  height: number;
  createdAt: string;
  originDraftId?: string;
}

export interface Selection {
  id: string;
  documentId: string;
  versionId: string;
  bbox: BBox;
  width: number;
  height: number;
  whitePixels: number;
  createdAt: string;
}

/** A pending image candidate. Only created when the snapshot was still current. */
export interface Draft {
  id: string;
  documentId: string;
  /** null for a first generated image in a blank document (no uploaded root yet). */
  baseVersionId: string | null;
  prompt: string;
  kind: 'generate' | 'edit' | 'edit_region' | 'remove';
  width: number;
  height: number;
  createdAt: string;
  snapshot: Snapshot;
  accepted: boolean;
  discarded: boolean;
  stale: boolean;
  staleReason?: string;
  /** What kind of version adoption would create. */
  versionKind?: 'generated' | 'edited' | 'region_edit' | 'erased';
  label?: string;
}

export interface Snapshot {
  documentId: string;
  rev: number;
  versionId: string | null;
  selectionId: string | null;
  requestId: string;
  toolCallId?: string;
}

export type TraceStatus = 'running' | 'ok' | 'error' | 'stale';

export interface ToolTrace {
  id: string;
  turnId: string;
  toolCallId: string;
  step: number;
  name: string;
  args: Record<string, unknown>;
  status: TraceStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  versionId?: string | null;
  selectionId?: string | null;
  hasSelection?: boolean;
  result?: unknown;
  error?: string;
  /** Image produced by a request whose snapshot became stale; visible only in the trace. */
  staleImageUrl?: string;
  draftId?: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

export interface Turn {
  id: string;
  documentId: string;
  userText: string;
  createdAt: string;
  status: 'running' | 'done' | 'error';
  /** Current bound canvas version for this turn; agent switch_version refreshes it. */
  boundVersionId: string | null;
  /** Current bound selection for this turn (must belong to boundVersionId). */
  boundSelectionId: string | null;
  /** External canvas revision this turn was created at (or last refreshed after switch_version). */
  rev: number;
  requestId: string;
  messages: ChatMessage[];
  traces: ToolTrace[];
  assistantText: string;
  error?: string;
  steps: number;
}

export interface DocumentState {
  id: string;
  name: string;
  createdAt: string;
  /** External (user-side) canvas revision. Monotonic; never decremented. */
  rev: number;
  currentVersionId: string | null;
  versionOrder: string[];
  versions: Record<string, Version>;
  selections: Record<string, Selection>;
  currentSelectionId: string | null;
  drafts: Record<string, Draft>;
  turns: Turn[];
  activeTurnId: string | null;
}

export interface PublicVersion {
  id: string;
  parentId: string | null;
  activeChildId: string | null;
  kind: Version['kind'];
  label: string;
  prompt?: string;
  width: number;
  height: number;
  createdAt: string;
  imageUrl: string;
  depth: number;
}

export interface PublicDocument {
  id: string;
  name: string;
  createdAt: string;
  rev: number;
  currentVersionId: string | null;
  currentSelectionId: string | null;
  currentSelection: (Selection & { maskUrl: string; annotatedUrl: string }) | null;
  previewDraft: (Draft & { imageUrl: string }) | null;
  versions: PublicVersion[];
  canUndo: boolean;
  canRedo: boolean;
  activeTurnId: string | null;
  turns: PublicTurn[];
}

export interface PublicTurn {
  id: string;
  userText: string;
  createdAt: string;
  status: Turn['status'];
  boundVersionId: string | null;
  boundSelectionId: string | null;
  rev: number;
  requestId: string;
  assistantText: string;
  error?: string;
  steps: number;
  traces: Array<ToolTrace & { resultPreview?: string }>;
}

export interface ImageBackendResult {
  buffer: Buffer;
  mime: 'image/png';
  width: number;
  height: number;
  /** HTTP status when the SDK exposes it (generateContent responses do). */
  httpStatus?: number;
  /** MIME type of the raw image part returned by the gateway (e.g. image/jpeg). */
  sourceMimeType?: string;
  transport?: 'interactions' | 'generate_content';
}

export interface SelectionAssets {
  maskPng: Buffer;
  annotatedPng: Buffer;
  bbox: BBox;
  selectionId: string;
  whitePixels: number;
}

export interface ImageEditInput {
  sourcePng: Buffer;
  sourceWidth: number;
  sourceHeight: number;
  prompt: string;
  selection?: SelectionAssets;
}

export interface ImageBackend {
  readonly id: 'gemini' | 'fixture';
  readonly model: string;
  readonly selectionMode: SelectionMode;
  readonly configured: boolean;
  generate(prompt: string): Promise<ImageBackendResult>;
  edit(input: ImageEditInput): Promise<ImageBackendResult>;
}
