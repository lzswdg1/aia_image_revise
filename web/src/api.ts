import type { DocumentSummary, Health, PublicDocument } from './types';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  if (!response.ok) {
    const message =
      (data as { error?: string } | null)?.error ?? `请求失败（HTTP ${response.status}）`;
    const error = new Error(message) as Error & { status?: number; code?: string };
    error.status = response.status;
    error.code = (data as { code?: string } | null)?.code;
    throw error;
  }
  return data as T;
}

async function jsonPost<T>(url: string, body: unknown = {}): Promise<T> {
  return request<T>(url, { method: 'POST', body: JSON.stringify(body) });
}

export const api = {
  health: () => request<Health>('/api/health'),
  listDocuments: () => request<{ documents: DocumentSummary[] }>('/api/documents'),
  createDocument: (name: string, dataUrl?: string) =>
    jsonPost<{ document: PublicDocument }>('/api/documents', {
      name,
      ...(dataUrl !== undefined ? { dataBase64: dataUrl } : {}),
    }),
  getDocument: (id: string) =>
    request<{ document: PublicDocument }>(`/api/documents/${id}`),
  switchVersion: (id: string, versionId: string) =>
    jsonPost<{ document: PublicDocument }>(`/api/documents/${id}/canvas/switch-version`, { versionId }),
  documentSwitch: (id: string) =>
    jsonPost<{ document: PublicDocument }>(`/api/documents/${id}/canvas/document-switch`),
  selectionTouch: (id: string) =>
    jsonPost<{ document: PublicDocument; rev: number }>(`/api/documents/${id}/canvas/selection-touch`),
  commitSelection: (
    id: string,
    payload: {
      baseVersionId: string;
      revision: number;
      versionId?: string;
      maskPng: string;
      annotatedPng: string;
      bbox: unknown;
    },
  ) => jsonPost<{ document: PublicDocument; selection: { id: string } }>(`/api/documents/${id}/selections`, payload),
  clearSelection: (id: string) =>
    request<{ document: PublicDocument }>(`/api/documents/${id}/selection`, { method: 'DELETE' }),
  undo: (id: string) => jsonPost<{ document: PublicDocument }>(`/api/documents/${id}/undo`),
  redo: (id: string) => jsonPost<{ document: PublicDocument }>(`/api/documents/${id}/redo`),
  sendMessage: (id: string, message: string) =>
    jsonPost<{ document: PublicDocument; turnId: string }>(`/api/documents/${id}/turns`, { message }),
  acceptDraft: (id: string, draftId: string) =>
    jsonPost<{ document: PublicDocument; versionId: string }>(`/api/documents/${id}/drafts/${draftId}/accept`),
  discardDraft: (id: string, draftId: string) =>
    jsonPost<{ document: PublicDocument }>(`/api/documents/${id}/drafts/${draftId}/discard`),
};

export function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

export async function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result);
      resolve(value.slice(value.indexOf(',') + 1));
    };
    reader.onerror = () => reject(new Error('读取 blob 失败'));
    reader.readAsDataURL(blob);
  });
}
