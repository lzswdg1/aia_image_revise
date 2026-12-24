import { useCallback, useEffect, useRef, useState } from 'react';
import { api, fileToDataUrl } from './api';
import type { CanvasView, DocumentSummary, Health, PublicDocument, TraceFocusImage } from './types';
import { CanvasEditor } from './components/CanvasEditor';
import { ChatPanel } from './components/ChatPanel';
import { TopBar } from './components/TopBar';
import { VersionList } from './components/VersionList';
import { BlankCanvas } from './components/BlankCanvas';
import { getCompareTarget } from './lib/version-tree';

export function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [doc, setDoc] = useState<PublicDocument | null>(null);
  const [docs, setDocs] = useState<DocumentSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [canvasView, setCanvasView] = useState<CanvasView>('current');
  const [focusImage, setFocusImage] = useState<TraceFocusImage | null>(null);
  const docRef = useRef<PublicDocument | null>(null);
  const refreshTimer = useRef<number | null>(null);
  const refreshSeq = useRef(0);
  const previousViewRef = useRef<CanvasView>('current');

  const adopt = useCallback((next: PublicDocument) => {
    const current = docRef.current;
    // Same-document snapshots are ordered by the monotonically increasing
    // external revision; an older in-flight refresh must never roll the UI back.
    if (current && current.id === next.id && next.rev < current.rev) return;
    docRef.current = next;
    setDoc(next);
  }, []);

  const refreshDocument = useCallback(async () => {
    const current = docRef.current;
    if (!current) return;
    const seq = ++refreshSeq.current;
    try {
      const result = await api.getDocument(current.id);
      // Only the newest refresh may apply, and the rev guard in adopt() drops
      // any response that was overtaken by a user action.
      if (seq !== refreshSeq.current) return;
      if (docRef.current?.id === current.id) adopt(result.document);
    } catch {
      /* transient SSE refresh failures are non-fatal */
    }
  }, [adopt]);

  useEffect(() => {
    void (async () => {
      try {
        const [healthResult, list] = await Promise.all([api.health(), api.listDocuments()]);
        setHealth(healthResult);
        if (list.documents.length > 0) {
          setDocs(list.documents);
          const first = list.documents[list.documents.length - 1]!;
          const result = await api.getDocument(first.id);
          adopt(result.document);
        } else {
          // No upload yet: open a blank document so the right-side chat and its
          // input are usable immediately; the first accepted generate becomes root.
          const created = await api.createDocument('新对话');
          adopt(created.document);
          const refreshed = await api.listDocuments();
          setDocs(refreshed.documents);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, [adopt]);

  // SSE: refresh the document snapshot on every real tool event. Events carry
  // turn_id/tool_call_id but the UI's source of truth stays the REST document.
  useEffect(() => {
    if (!doc?.id) return;
    const source = new EventSource(`/api/documents/${doc.id}/events`);
    const schedule = () => {
      if (refreshTimer.current !== null) return;
      refreshTimer.current = window.setTimeout(() => {
        refreshTimer.current = null;
        void refreshDocument();
      }, 60);
    };
    const names = [
      'hello',
      'turn.started',
      'assistant.message',
      'tool.started',
      'tool.finished',
      'draft.created',
      'draft.stale',
      'version.created',
      'document.changed',
      'turn.finished',
    ];
    for (const name of names) source.addEventListener(name, schedule);
    source.onerror = () => {
      /* EventSource auto-reconnects; no UI error needed */
    };
    return () => {
      for (const name of names) source.removeEventListener(name, schedule);
      source.close();
      if (refreshTimer.current !== null) {
        window.clearTimeout(refreshTimer.current);
        refreshTimer.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc?.id, refreshDocument]);

  const draftId = doc?.previewDraft?.id ?? null;
  const currentVersion = doc?.versions.find((v) => v.id === doc.currentVersionId) ?? null;
  // 原图对比 targets the root of the current chain (not the direct parent).
  const compareTarget =
    doc && currentVersion ? getCompareTarget(doc.versions, currentVersion.id) : null;

  // A new current version (switch / accept / undo / redo / new doc) resets the
  // stage to the editable current view; adopting a new version also means the
  // old draft preview no longer exists.
  useEffect(() => {
    setCanvasView('current');
    setFocusImage(null);
  }, [doc?.currentVersionId, doc?.id]);

  // A valid preview draft becomes the stage view automatically; when the
  // snapshot goes stale / is accepted / discarded, fall back to current version.
  useEffect(() => {
    setFocusImage(null);
    if (draftId) {
      setCanvasView((view) => (view === 'compare' ? view : 'draft'));
    } else {
      setCanvasView((view) => (view === 'draft' ? 'current' : view));
    }
  }, [draftId]);

  useEffect(() => {
    if (!compareTarget) {
      setCanvasView((view) => (view === 'compare' ? 'current' : view));
    }
  }, [compareTarget?.id]);

  function changeView(next: CanvasView) {
    setFocusImage(null);
    if (next === 'compare') {
      if (canvasView !== 'compare') previousViewRef.current = canvasView;
    } else {
      previousViewRef.current = next;
    }
    setCanvasView(next);
  }

  function toggleCompare() {
    if (!compareTarget) return;
    if (canvasView === 'compare') {
      const previous = previousViewRef.current;
      changeView(previous === 'draft' && !draftId ? 'current' : previous === 'compare' ? 'current' : previous);
    } else {
      changeView('compare');
    }
  }

  function handleFocusImage(image: TraceFocusImage) {
    if (doc?.previewDraft && image.url === doc.previewDraft.imageUrl) {
      setFocusImage(null);
      setCanvasView('draft');
      return;
    }
    setFocusImage(image);
  }

  async function onUpload(file: File | null) {
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const dataUrl = await fileToDataUrl(file);
      const result = await api.createDocument(file.name, dataUrl);
      // Switching away from the previous document is a user-side operation:
      // bump its external revision so any in-flight turn becomes stale.
      if (doc) await api.documentSwitch(doc.id).catch(() => undefined);
      adopt(result.document);
      setCanvasView('current');
      setFocusImage(null);
      const list = await api.listDocuments();
      setDocs(list.documents);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  }

  async function switchDocument(id: string) {
    if (!id || id === doc?.id) return;
    setBusy(true);
    setError(null);
    try {
      if (doc) await api.documentSwitch(doc.id).catch(() => undefined);
      const result = await api.getDocument(id);
      adopt(result.document);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function runAction(action: () => Promise<{ document: PublicDocument }>) {
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      adopt(result.document);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      void refreshDocument();
    } finally {
      setBusy(false);
    }
  }

  function acceptDraft() {
    if (!doc?.previewDraft) return;
    const draftIdToAccept = doc.previewDraft.id;
    void runAction(() => api.acceptDraft(doc.id, draftIdToAccept));
  }

  function discardDraft() {
    if (!doc?.previewDraft) return;
    const draftIdToDiscard = doc.previewDraft.id;
    void runAction(() => api.discardDraft(doc.id, draftIdToDiscard));
  }

  return (
    <div className="app-shell">
      <TopBar
        health={health}
        doc={doc}
        docs={docs}
        busy={busy}
        uploading={uploading}
        onUploadFile={(file) => void onUpload(file)}
        onSwitchDocument={(id) => void switchDocument(id)}
        onUndo={() => doc && void runAction(() => api.undo(doc.id))}
        onRedo={() => doc && void runAction(() => api.redo(doc.id))}
        onToggleCompare={toggleCompare}
        compareActive={canvasView === 'compare'}
        compareAvailable={Boolean(compareTarget)}
      />

      {error && (
        <div className="error-toast" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="关闭错误">
            ✕
          </button>
        </div>
      )}

      <div className="workspace">
        <aside className="sidebar" aria-label="版本历史侧栏">
          {doc && (
            <VersionList
              doc={doc}
              busy={busy}
              onSwitch={(versionId) =>
                void runAction(() => api.switchVersion(doc.id, versionId))
              }
            />
          )}
        </aside>

        <main className="center-pane" aria-label="画布工作区">
          {doc && currentVersion ? (
            <CanvasEditor
              key={doc.id}
              doc={doc}
              view={canvasView}
              actionBusy={busy}
              focusImage={focusImage}
              onViewChange={changeView}
              onCloseFocus={() => setFocusImage(null)}
              onDocument={adopt}
              onError={(message) => setError(message)}
              onAcceptDraft={acceptDraft}
              onDiscardDraft={discardDraft}
            />
          ) : doc ? (
            <BlankCanvas
              doc={doc}
              actionBusy={busy}
              onAcceptDraft={acceptDraft}
              onDiscardDraft={discardDraft}
            />
          ) : (
            <div className="empty-center">上传图片开始</div>
          )}
        </main>

        <aside className="right-pane" aria-label="对话与工具轨迹">
          {doc ? (
            <ChatPanel
              doc={doc}
              health={health}
              onDocument={adopt}
              onError={(message) => setError(message)}
              onFocusImage={handleFocusImage}
            />
          ) : (
            <div className="empty-right">上传图片后开始对话</div>
          )}
        </aside>
      </div>
    </div>
  );
}
