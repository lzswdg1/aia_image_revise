import { useEffect, useRef } from 'react';
import { ResultComparison } from '../legacy/compare';
import type { BBox, PublicVersion } from '../types';

interface Props {
  before: PublicVersion;
  after: PublicVersion;
  bbox?: BBox | null;
}

/** Stage-native before/after compare controlled by the adapted legacy compare.js. */
export function CompareView({ before, after, bbox }: Props) {
  const frameRef = useRef<HTMLDivElement>(null);
  const originalRef = useRef<HTMLImageElement>(null);
  const resultRef = useRef<HTMLImageElement>(null);
  const rangeRef = useRef<HTMLInputElement>(null);
  const originalButtonRef = useRef<HTMLButtonElement>(null);
  const zoomButtonRef = useRef<HTMLButtonElement>(null);
  const dividerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<ResultComparison | null>(null);

  useEffect(() => {
    if (
      !frameRef.current ||
      !originalRef.current ||
      !resultRef.current ||
      !rangeRef.current ||
      !originalButtonRef.current ||
      !zoomButtonRef.current ||
      !dividerRef.current ||
      !scrollRef.current
    ) {
      return;
    }
    controllerRef.current = new ResultComparison({
      frame: frameRef.current,
      original: originalRef.current,
      result: resultRef.current,
      range: rangeRef.current,
      originalButton: originalButtonRef.current,
      zoomButton: zoomButtonRef.current,
      divider: dividerRef.current,
      scroll: scrollRef.current,
    });
    return () => {
      controllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.show(before.imageUrl, after.imageUrl, { bbox: bbox ?? null });
  }, [before.imageUrl, after.imageUrl, bbox]);

  return (
    <div className="compare-view">
      <div className="compare-scroll" ref={scrollRef}>
        <div
          className="compare-frame"
          ref={frameRef}
          style={{ ['--image-width' as string]: `${after.width}px` }}
        >
          <img ref={resultRef} alt="当前版本" draggable={false} />
          <img ref={originalRef} id="compare-original" alt="改前版本" draggable={false} />
          <div className="compare-divider" ref={dividerRef} />
        </div>
      </div>
      <div className="compare-controls">
        <input ref={rangeRef} type="range" min={0} max={100} defaultValue={50} aria-label="对比分割位置" />
        <button type="button" className="btn btn-compact" ref={originalButtonRef} aria-pressed="false">
          查看原图
        </button>
        <button type="button" className="btn btn-compact" ref={zoomButtonRef} aria-pressed="false">
          100% 局部
        </button>
      </div>
    </div>
  );
}
