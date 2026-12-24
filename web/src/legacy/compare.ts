/**
 * Adapted from the old project's public/compare.js. The old script wired an
 * "original vs result" slider for a single erase result. It now compares the
 * current adopted version with its parent version in the new version tree and
 * is driven by React refs instead of page-wide elements.
 */

export interface CompareElements {
  frame: HTMLElement;
  original: HTMLImageElement;
  result: HTMLImageElement;
  range: HTMLInputElement;
  originalButton: HTMLButtonElement;
  zoomButton: HTMLButtonElement;
  divider: HTMLElement;
  scroll: HTMLElement;
}

export class ResultComparison {
  private readonly el: CompareElements;
  private bbox: { x0: number; y0: number; x1: number; y1: number } | null = null;

  constructor(elements: CompareElements) {
    this.el = elements;
    elements.range.addEventListener('input', () => this.setSplit(Number(elements.range.value)));
    elements.originalButton.addEventListener('click', () => {
      this.setSplit(elements.range.value === '100' ? 50 : 100);
    });
    elements.zoomButton.addEventListener('click', () => {
      this.setZoom(!elements.frame.classList.contains('native'));
    });
    elements.divider.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      elements.divider.setPointerCapture(event.pointerId);
    });
    elements.divider.addEventListener('pointermove', (event) => {
      if (!elements.divider.hasPointerCapture(event.pointerId)) return;
      const frame = elements.frame.getBoundingClientRect();
      const percent = Math.round(((event.clientX - frame.left) / frame.width) * 100);
      this.setSplit(Math.max(1, Math.min(99, percent)));
    });
  }

  show(
    originalUrl: string,
    resultUrl: string,
    options: { bbox?: { x0: number; y0: number; x1: number; y1: number } | null } = {},
  ): void {
    this.bbox = options.bbox ?? null;
    this.el.original.src = originalUrl;
    this.el.result.src = resultUrl;
    this.setSplit(50);
    this.setZoom(false);
  }

  setSplit(value: number): void {
    const clamped = Math.max(0, Math.min(100, value));
    this.el.range.value = String(clamped);
    this.el.frame.style.setProperty('--split', `${clamped}%`);
    this.el.frame.classList.toggle('at-edge', clamped === 0 || clamped === 100);
    this.el.originalButton.setAttribute('aria-pressed', String(clamped === 100));
    this.el.originalButton.textContent = clamped === 100 ? '恢复对比' : '查看原图';
  }

  setZoom(nativeSize: boolean): void {
    this.el.frame.classList.toggle('native', nativeSize);
    this.el.zoomButton.setAttribute('aria-pressed', String(nativeSize));
    this.el.zoomButton.textContent = nativeSize ? '适应窗口' : '100% 局部';
    if (nativeSize && this.bbox && this.el.scroll) {
      const second = this.el.result.naturalWidth || this.el.result.width || 1;
      const scale = second;
      this.el.scroll.scrollTo(
        Math.max(0, this.bbox.x0 * scale - this.el.scroll.clientWidth / 2),
        Math.max(0, this.bbox.y0 * scale - this.el.scroll.clientHeight / 2),
      );
    } else if (this.el.scroll) {
      this.el.scroll.scrollTo(0, 0);
    }
  }
}
