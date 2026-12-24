import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanvasView, PublicDocument, TraceFocusImage } from '../types';
import { api, blobToBase64 } from '../api';
import {
  canvasToPngBlob,
  clampRect,
  computeBBox,
  maskImageDataToPngCanvas,
  paintBrushSegment,
  paintRect,
  pointerToImagePoint,
  type ImagePoint,
  type ImageRect,
} from '../legacy/brush';
import { CompareView } from './CompareView';
import { getCompareTarget } from '../lib/version-tree';

interface Props {
  doc: PublicDocument;
  view: CanvasView;
  actionBusy: boolean;
  focusImage: TraceFocusImage | null;
  onViewChange: (view: CanvasView) => void;
  onCloseFocus: () => void;
  onDocument: (doc: PublicDocument) => void;
  onError: (message: string | null) => void;
  onAcceptDraft: () => void;
  onDiscardDraft: () => void;
}

type Gesture =
  | { pointerId: number; mode: 'brush'; last: ImagePoint }
  | { pointerId: number; mode: 'rect'; start: ImagePoint; before: ImageData };

const SELECTION_TINT = 'rgba(220, 38, 38, 0.35)';
const SELECTION_EDGE = 'rgba(220, 38, 38, 0.9)';

export function CanvasEditor({
  doc,
  view,
  actionBusy,
  focusImage,
  onViewChange,
  onCloseFocus,
  onDocument,
  onError,
  onAcceptDraft,
  onDiscardDraft,
}: Props) {
  const version = doc.versions.find((v) => v.id === doc.currentVersionId)!;
  // 原图对比 always targets the root of the chain (initial upload / first generated).
  const compareTarget = getCompareTarget(doc.versions, version.id);
  const draft = doc.previewDraft;

  const overlayRef = useRef<HTMLCanvasElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const maskRef = useRef<HTMLCanvasElement | null>(null);
  const outlineRef = useRef<HTMLCanvasElement | null>(null);
  const interiorRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const touchPromiseRef = useRef<Promise<PublicDocument | null> | null>(null);
  const touchedRef = useRef(false);
  const dirtyRef = useRef(false);
  const loadedSelectionRef = useRef<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [tool, setTool] = useState<'brush' | 'rect'>('brush');
  const [brushPx, setBrushPx] = useState(28);
  const [selectBusy, setSelectBusy] = useState(false);
  const [fitCurrent, setFitCurrent] = useState({ width: 0, height: 0 });
  const [fitDraft, setFitDraft] = useState({ width: 0, height: 0 });

  const activeView: CanvasView =
    view === 'compare' && !compareTarget
      ? 'current'
      : view === 'draft' && !draft
        ? 'current'
        : view;
  const showDraftBar = Boolean(draft) && activeView !== 'compare' && !focusImage;

  const fail = useCallback(
    (message: string | null) => {
      onError(message);
    },
    [onError],
  );

  /**
   * Overlay presentation: same raster → red fill rgba(220,38,38,.35) plus a
   * 1px red border computed by eroding the mask silhouette. This canvas is
   * also composited into annotated_png so UI and export stay identical.
   */
  const paintOverlay = useCallback(() => {
    const canvas = overlayRef.current;
    const mask = maskRef.current;
    if (!canvas || !mask) return;
    const context = canvas.getContext('2d');
    if (!context) return;

    context.clearRect(0, 0, canvas.width, canvas.height);
    context.save();
    context.globalCompositeOperation = 'source-over';
    context.drawImage(mask, 0, 0);
    context.globalCompositeOperation = 'source-in';
    context.fillStyle = SELECTION_TINT;
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.restore();

    // Thin border = silhouette minus its 4-neighbour erosion (1px inner ring).
    let interior = interiorRef.current;
    if (!interior) {
      interior = document.createElement('canvas');
      interiorRef.current = interior;
    }
    if (interior.width !== canvas.width || interior.height !== canvas.height) {
      interior.width = canvas.width;
      interior.height = canvas.height;
    }
    const inner = interior.getContext('2d');
    if (!inner) return;
    inner.clearRect(0, 0, interior.width, interior.height);
    inner.globalCompositeOperation = 'source-over';
    inner.drawImage(mask, 0, 0);
    inner.globalCompositeOperation = 'destination-in';
    inner.drawImage(mask, 1, 0);
    inner.drawImage(mask, -1, 0);
    inner.drawImage(mask, 0, 1);
    inner.drawImage(mask, 0, -1);
    inner.globalCompositeOperation = 'source-over';

    let outline = outlineRef.current;
    if (!outline) {
      outline = document.createElement('canvas');
      outlineRef.current = outline;
    }
    if (outline.width !== canvas.width || outline.height !== canvas.height) {
      outline.width = canvas.width;
      outline.height = canvas.height;
    }
    const border = outline.getContext('2d');
    if (!border) return;
    border.clearRect(0, 0, outline.width, outline.height);
    border.globalCompositeOperation = 'source-over';
    border.drawImage(mask, 0, 0);
    border.globalCompositeOperation = 'destination-out';
    border.drawImage(interior, 0, 0);
    border.globalCompositeOperation = 'source-in';
    border.fillStyle = SELECTION_EDGE;
    border.fillRect(0, 0, outline.width, outline.height);
    border.globalCompositeOperation = 'source-over';
    context.drawImage(outline, 0, 0);
  }, []);

  const loadMaskFromUrl = useCallback(
    async (url: string) => {
      const mask = maskRef.current;
      if (!mask) return;
      const image = new Image();
      image.src = url;
      await image.decode();
      const temp = document.createElement('canvas');
      temp.width = mask.width;
      temp.height = mask.height;
      const tctx = temp.getContext('2d')!;
      tctx.drawImage(image, 0, 0, mask.width, mask.height);
      const source = tctx.getImageData(0, 0, mask.width, mask.height);
      const out = tctx.createImageData(mask.width, mask.height);
      for (let i = 0; i < source.data.length; i += 4) {
        const white = source.data[i] > 127;
        out.data[i] = 255;
        out.data[i + 1] = 255;
        out.data[i + 2] = 255;
        out.data[i + 3] = white ? 255 : 0;
      }
      const context = mask.getContext('2d')!;
      context.clearRect(0, 0, mask.width, mask.height);
      context.putImageData(out, 0, 0);
      paintOverlay();
    },
    [paintOverlay],
  );

  const resetMask = useCallback(() => {
    const mask = maskRef.current;
    if (mask) mask.getContext('2d')!.clearRect(0, 0, mask.width, mask.height);
    dirtyRef.current = false;
    setDirty(false);
    touchedRef.current = false;
    touchPromiseRef.current = null;
    loadedSelectionRef.current = null;
    paintOverlay();
  }, [paintOverlay]);

  // Version changes are the one moment the local raster must be rebuilt: it is
  // always exactly the standardized version image's pixel size.
  useEffect(() => {
    const mask = document.createElement('canvas');
    mask.width = version.width;
    mask.height = version.height;
    maskRef.current = mask;
    gestureRef.current = null;
    resetMask();
    const sel = doc.currentSelection;
    if (sel && sel.versionId === version.id) {
      loadedSelectionRef.current = sel.id;
      void loadMaskFromUrl(sel.maskUrl).catch((error) => fail(error.message));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.currentVersionId]);

  // A selection committed by someone else (e.g. another tab) is adopted by the
  // raster, unless the user is in the middle of drawing a new one.
  useEffect(() => {
    const sel = doc.currentSelection;
    if (sel && sel.versionId === doc.currentVersionId) {
      if (loadedSelectionRef.current !== sel.id && !dirtyRef.current) {
        loadedSelectionRef.current = sel.id;
        void loadMaskFromUrl(sel.maskUrl).catch((error) => fail(error.message));
      }
    } else if (!sel && loadedSelectionRef.current && !touchedRef.current && !dirtyRef.current) {
      loadedSelectionRef.current = null;
      resetMask();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.currentSelectionId]);

  useEffect(() => {
    paintOverlay();
  }, [paintOverlay, version.id]);

  // Fit the editable stage exactly: the overlay canvas and the image share one
  // display box, so pointer→native-pixel math stays exact at any viewport.
  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const compute = () => {
      const style = getComputedStyle(element);
      const width =
        element.clientWidth -
        parseFloat(style.paddingLeft || '0') -
        parseFloat(style.paddingRight || '0');
      const height =
        element.clientHeight -
        parseFloat(style.paddingTop || '0') -
        parseFloat(style.paddingBottom || '0');
      if (width <= 0 || height <= 0) return;
      const fit = (w: number, h: number) => {
        const scale = Math.min(width / w, height / h);
        return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
      };
      const nextCurrent = fit(version.width, version.height);
      setFitCurrent((previous) =>
        previous.width === nextCurrent.width && previous.height === nextCurrent.height
          ? previous
          : nextCurrent,
      );
      if (draft) {
        const nextDraft = fit(draft.width, draft.height);
        setFitDraft((previous) =>
          previous.width === nextDraft.width && previous.height === nextDraft.height
            ? previous
            : nextDraft,
        );
      }
    };
    compute();
    const observer = new ResizeObserver(compute);
    observer.observe(element);
    window.addEventListener('resize', compute);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', compute);
    };
  }, [version.width, version.height, draft?.id, draft?.width, draft?.height, activeView, focusImage?.url]);

  function markDirty() {
    dirtyRef.current = true;
    setDirty(true);
  }

  function brushRadius(): number {
    const canvas = overlayRef.current;
    if (!canvas) return 2;
    const box = canvas.getBoundingClientRect();
    const scale = version.width / Math.max(1, box.width);
    return Math.max(1, (brushPx * scale) / 2);
  }

  function localPoint(event: React.PointerEvent<HTMLCanvasElement>): ImagePoint {
    const canvas = overlayRef.current!;
    return pointerToImagePoint(event, canvas.getBoundingClientRect(), version.width, version.height);
  }

  function onPointerDown(event: React.PointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0 || selectBusy || actionBusy || activeView !== 'current') return;
    const canvas = overlayRef.current;
    const mask = maskRef.current;
    if (!canvas || !mask) return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);

    if (!touchedRef.current) {
      // User-side "start editing a selection": bumps external rev so any
      // in-flight edit snapshot becomes stale.
      touchedRef.current = true;
      touchPromiseRef.current = api.selectionTouch(doc.id).then((result) => {
        onDocument(result.document);
        return result.document;
      }).catch((error: Error) => {
        fail(error.message);
        return null;
      });
    }

    const context = mask.getContext('2d')!;
    const point = localPoint(event);
    if (tool === 'brush') {
      gestureRef.current = { pointerId: event.pointerId, mode: 'brush', last: point };
      paintBrushSegment(context, null, point, brushRadius());
    } else {
      gestureRef.current = {
        pointerId: event.pointerId,
        mode: 'rect',
        start: point,
        before: context.getImageData(0, 0, mask.width, mask.height),
      };
      paintRect(context, clampRect(point, point, mask.width, mask.height));
    }
    markDirty();
    paintOverlay();
  }

  function onPointerMove(event: React.PointerEvent<HTMLCanvasElement>) {
    const gesture = gestureRef.current;
    const mask = maskRef.current;
    if (!gesture || !mask || gesture.pointerId !== event.pointerId) return;
    event.preventDefault();
    const context = mask.getContext('2d')!;
    const point = localPoint(event);
    if (gesture.mode === 'brush') {
      paintBrushSegment(context, gesture.last, point, brushRadius());
      gesture.last = point;
    } else {
      context.putImageData(gesture.before, 0, 0);
      const rect: ImageRect = clampRect(gesture.start, point, mask.width, mask.height);
      paintRect(context, rect);
    }
    markDirty();
    paintOverlay();
  }

  function onPointerUp(event: React.PointerEvent<HTMLCanvasElement>) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    if (overlayRef.current?.hasPointerCapture(event.pointerId)) {
      overlayRef.current.releasePointerCapture(event.pointerId);
    }
    paintOverlay();
  }

  async function confirmSelection() {
    if (selectBusy || actionBusy || !dirtyRef.current) return;
    const mask = maskRef.current;
    if (!mask) return;
    setSelectBusy(true);
    fail(null);
    try {
      // selection-touch bumps the external revision; use that latest document
      // snapshot for the new baseVersionId/revision selection contract.
      let latestDoc = doc;
      if (touchPromiseRef.current) {
        const touched = await touchPromiseRef.current;
        if (touched) latestDoc = touched;
      }
      // A pending local mask can outlive an unrelated revision bump (for
      // example: draw first, then send a chat turn, then confirm). Take the
      // authoritative revision from the server right before submitting; the
      // server still rejects genuinely concurrent changes with 409.
      const fresh = await api.getDocument(doc.id);
      latestDoc = fresh.document;
      onDocument(latestDoc);
      if (latestDoc.currentVersionId !== version.id) {
        throw new Error('画布版本已变化，请重新框选后再确认');
      }
      const imageData = mask.getContext('2d')!.getImageData(0, 0, mask.width, mask.height);
      const bbox = computeBBox(imageData, mask.width, mask.height);
      if (!bbox) throw new Error('选区为空（没有白色像素），请先涂抹或框选');
      // All three artifacts come from this same raster.
      const binaryCanvas = maskImageDataToPngCanvas(imageData);
      const maskBlob = await canvasToPngBlob(binaryCanvas);

      const annotated = document.createElement('canvas');
      annotated.width = version.width;
      annotated.height = version.height;
      const actx = annotated.getContext('2d')!;
      const sourceImage = imageRef.current;
      if (!sourceImage) throw new Error('版本图尚未加载');
      await sourceImage.decode().catch(() => undefined);
      actx.drawImage(sourceImage, 0, 0, version.width, version.height);
      // Use the displayed overlay canvas so annotated_png mirrors the UI
      // exactly (same 35% red fill and thin red border).
      if (overlayRef.current) actx.drawImage(overlayRef.current, 0, 0);
      const annotatedBlob = await canvasToPngBlob(annotated);

      const result = await api.commitSelection(doc.id, {
        baseVersionId: latestDoc.currentVersionId ?? version.id,
        revision: latestDoc.rev,
        versionId: version.id,
        maskPng: await blobToBase64(maskBlob),
        annotatedPng: await blobToBase64(annotatedBlob),
        bbox,
      });
      loadedSelectionRef.current = result.selection.id;
      dirtyRef.current = false;
      setDirty(false);
      touchedRef.current = false;
      touchPromiseRef.current = null;
      onDocument(result.document);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    } finally {
      setSelectBusy(false);
    }
  }

  async function clearSelection() {
    if (selectBusy || actionBusy) return;
    setSelectBusy(true);
    fail(null);
    try {
      if (doc.currentSelectionId) {
        const result = await api.clearSelection(doc.id);
        onDocument(result.document);
      }
      resetMask();
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    } finally {
      setSelectBusy(false);
    }
  }

  const toolbarDisabled = selectBusy || actionBusy;
  const selectionLabel = doc.currentSelection
    ? doc.currentSelection.id
    : dirty
      ? '绘制中'
      : '无选区';

  return (
    <section className="canvas-editor">
      <div className="canvas-top">
        <div className="view-tabs" role="tablist" aria-label="画布视图">
          <button
            type="button"
            role="tab"
            className={`view-tab ${activeView === 'current' ? 'is-active' : ''}`}
            data-view="current"
            aria-selected={activeView === 'current'}
            onClick={() => onViewChange('current')}
          >
            当前版本
          </button>
          <button
            type="button"
            role="tab"
            className={`view-tab ${activeView === 'draft' ? 'is-active' : ''}`}
            data-view="draft"
            aria-selected={activeView === 'draft'}
            disabled={!draft}
            onClick={() => onViewChange('draft')}
          >
            待采纳预览
          </button>
          <button
            type="button"
            role="tab"
            className={`view-tab ${activeView === 'compare' ? 'is-active' : ''}`}
            data-view="compare"
            aria-selected={activeView === 'compare'}
            disabled={!compareTarget}
            onClick={() => onViewChange('compare')}
          >
            原图对比
          </button>
        </div>

        {activeView === 'current' && (
          <div className="selection-toolbar" aria-label="选区工具">
            <div className="segmented" role="group" aria-label="选区方式">
              <button
                type="button"
                data-action="tool-brush"
                className={tool === 'brush' ? 'is-active' : ''}
                aria-pressed={tool === 'brush'}
                onClick={() => setTool('brush')}
                disabled={toolbarDisabled}
              >
                画笔
              </button>
              <button
                type="button"
                data-action="tool-rect"
                className={tool === 'rect' ? 'is-active' : ''}
                aria-pressed={tool === 'rect'}
                onClick={() => setTool('rect')}
                disabled={toolbarDisabled}
              >
                矩形
              </button>
            </div>

            {tool === 'brush' && (
              <label className="brush-size">
                笔刷大小
                <input
                  type="range"
                  min={8}
                  max={96}
                  value={brushPx}
                  onChange={(event) => setBrushPx(Number(event.target.value))}
                  disabled={toolbarDisabled}
                />
                <span className="mono brush-value">{brushPx}px</span>
              </label>
            )}

            <button
              type="button"
              className="btn btn-primary btn-compact"
              data-action="confirm-selection"
              onClick={confirmSelection}
              disabled={!dirty || toolbarDisabled}
            >
              {selectBusy ? '处理中…' : '确认选区'}
            </button>
            <button
              type="button"
              className="btn btn-compact"
              data-action="clear-selection"
              onClick={clearSelection}
              disabled={toolbarDisabled || (!dirty && !doc.currentSelectionId)}
            >
              清除选区
            </button>
          </div>
        )}
      </div>

      <div className="stage-area">
        <div className={`stage-viewport ${showDraftBar ? 'has-actionbar' : ''}`} ref={viewportRef}>
          <div
            className="stage-canvas"
            style={{
              width: fitCurrent.width,
              height: fitCurrent.height,
              display: activeView === 'current' ? 'block' : 'none',
            }}
          >
            <img
              ref={imageRef}
              src={version.imageUrl}
              alt={`当前版本 ${version.id}`}
              draggable={false}
            />
            <canvas
              ref={overlayRef}
              className="selection-overlay"
              width={version.width}
              height={version.height}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
            />
          </div>

          {draft && (
            <div
              className="stage-canvas stage-static"
              style={{
                width: fitDraft.width,
                height: fitDraft.height,
                display: activeView === 'draft' ? 'block' : 'none',
              }}
            >
              <img
                src={draft.imageUrl}
                alt="待采纳预览"
                draggable={false}
              />
            </div>
          )}

          {activeView === 'compare' && compareTarget && (
            <CompareView
              before={compareTarget}
              after={version}
              bbox={doc.currentSelection?.bbox ?? null}
            />
          )}
        </div>

        {focusImage && (
          <div className="trace-focus" role="dialog" aria-label="轨迹产物预览">
            <div className="trace-focus-head">
              <span className="trace-focus-label">{focusImage.label}</span>
              <button
                type="button"
                className="btn btn-compact"
                data-action="close-focus"
                onClick={onCloseFocus}
              >
                返回画布
              </button>
            </div>
            <div className="trace-focus-body">
              <img src={focusImage.url} alt={focusImage.label} draggable={false} />
            </div>
          </div>
        )}

        {showDraftBar && draft && (
          <div className="draft-action-bar" role="region" aria-label="待采纳预览操作">
            <span className="draft-prompt" title={draft.prompt}>
              {draft.prompt}
            </span>
            <button
              type="button"
              className="btn btn-primary btn-compact"
              data-action="accept-draft"
              onClick={onAcceptDraft}
              disabled={actionBusy}
            >
              采纳为新版本
            </button>
            <button
              type="button"
              className="btn btn-danger-quiet btn-compact"
              data-action="discard-draft"
              onClick={onDiscardDraft}
              disabled={actionBusy}
            >
              丢弃
            </button>
          </div>
        )}
      </div>

      <div className="canvas-status mono" title={doc.currentSelection ? JSON.stringify(doc.currentSelection.bbox) : undefined}>
        <span>
          {version.width} × {version.height}
        </span>
        <span className="status-sep">·</span>
        <span>{version.id}</span>
        <span className="status-sep">·</span>
        <span>rev {doc.rev}</span>
        <span className="status-sep">·</span>
        <span className="status-selection">{selectionLabel}</span>
      </div>
    </section>
  );
}
