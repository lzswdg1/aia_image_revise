/**
 * Adapted from the old project's public/brush.js.
 *
 * The old Brush class assumed one preview canvas + one mask overlay and a
 * single "applied selection". This PoC keeps the same pointer→pixel coordinate
 * transform and round stroke rasterization, but the same raster surface is now
 * the source of truth for mask_png, annotated_png and bbox, and it lives at the
 * standardized version image's native pixel size.
 */

export interface ImagePoint {
  x: number;
  y: number;
}

export interface ImageRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Pointer event coordinates → native pixels of the standardized version image. */
export function pointerToImagePoint(
  pointer: { clientX: number; clientY: number },
  displayBox: DOMRect,
  width: number,
  height: number,
): ImagePoint {
  const x = ((pointer.clientX - displayBox.left) / displayBox.width) * width;
  const y = ((pointer.clientY - displayBox.top) / displayBox.height) * height;
  return {
    x: Math.min(width - 1, Math.max(0, Math.floor(x))),
    y: Math.min(height - 1, Math.max(0, Math.floor(y))),
  };
}

/** Draw one white brush segment (or dot) into the mask raster. */
export function paintBrushSegment(
  context: CanvasRenderingContext2D,
  from: ImagePoint | null,
  to: ImagePoint,
  radius: number,
): void {
  context.save();
  context.globalCompositeOperation = 'source-over';
  context.fillStyle = '#ffffff';
  context.strokeStyle = '#ffffff';
  context.beginPath();
  if (from) {
    context.lineWidth = radius * 2;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.stroke();
  } else {
    context.arc(to.x, to.y, radius, 0, Math.PI * 2);
    context.fill();
  }
  context.restore();
}

export function clampRect(a: ImagePoint, b: ImagePoint, width: number, height: number): ImageRect {
  return {
    x0: Math.min(a.x, b.x),
    y0: Math.min(a.y, b.y),
    x1: Math.min(width, Math.max(a.x, b.x) + 1),
    y1: Math.min(height, Math.max(a.y, b.y) + 1),
  };
}

/** The rectangle is drawn opaque white, the same mask polarity as brush strokes. */
export function paintRect(context: CanvasRenderingContext2D, rect: ImageRect): void {
  context.save();
  context.fillStyle = '#ffffff';
  context.fillRect(rect.x0, rect.y0, rect.x1 - rect.x0, rect.y1 - rect.y0);
  context.restore();
}

/**
 * Compute the normalized bbox from the *thresholded* binary mask
 * (alpha > 127 → white). x1/y1 are exclusive, as required by the contract.
 */
export function computeBBox(
  imageData: ImageData,
  width: number,
  height: number,
): { x0: number; y0: number; x1: number; y1: number; whitePixels: number } | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let whitePixels = 0;
  const data = imageData.data;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = data[(y * width + x) * 4 + 3];
      if (alpha > 127) {
        whitePixels++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (whitePixels === 0) return null;
  return {
    x0: minX / width,
    y0: minY / height,
    x1: (maxX + 1) / width,
    y1: (maxY + 1) / height,
    whitePixels,
  };
}

/**
 * Threshold the anti-aliased raster into a 1-channel black/white PNG. White=edit,
 * black=keep. Drawn from the exact same ImageData that produced the bbox.
 */
export function maskImageDataToPngCanvas(imageData: ImageData): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const context = canvas.getContext('2d')!;
  const out = context.createImageData(imageData.width, imageData.height);
  for (let i = 0; i < imageData.data.length; i += 4) {
    const white = imageData.data[i + 3] > 127 ? 255 : 0;
    out.data[i] = white;
    out.data[i + 1] = white;
    out.data[i + 2] = white;
    out.data[i + 3] = 255;
  }
  context.putImageData(out, 0, 0);
  return canvas;
}

export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('导出 PNG 失败'))), 'image/png');
  });
}
