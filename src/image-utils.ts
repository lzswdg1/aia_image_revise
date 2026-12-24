import sharp from 'sharp';
import type { BBox } from './types.ts';

/** Uploaded file limit. The standardized version is always much smaller. */
export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
export const MAX_IMAGE_EDGE = 2048; // "2K" → at most 2048 px per edge (≤ ~4.2 MP)
export const MIN_HARD_MASK_EDGE = 512;
export const MAX_HARD_MASK_ASPECT = 8;

export class ImageValidationError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface NormalizedImage {
  buffer: Buffer;
  width: number;
  height: number;
  upgraded: boolean;
}

/**
 * Upload standardization (mandatory before an image may become a base version):
 *   1. EXIF orientation correction (`rotate()` with no args),
 *   2. proportional downscale to ≤ 2048 px on the long edge,
 *   3. flatten alpha onto white (result is always opaque RGB PNG).
 *
 * The front-end canvas, mask_png, and every Hard Mask base_image derive from this
 * one standardized version image.
 */
export async function normalizeUpload(input: Buffer): Promise<NormalizedImage> {
  if (input.length > MAX_UPLOAD_BYTES) {
    throw new ImageValidationError('UPLOAD_TOO_LARGE', '上传图片超过 32 MiB 限制');
  }
  let meta: sharp.Metadata;
  try {
    meta = await sharp(input).metadata();
  } catch {
    throw new ImageValidationError('INVALID_IMAGE', '无法解码上传的图片');
  }
  if (!meta.format) throw new ImageValidationError('INVALID_IMAGE', '无法识别图片格式');

  const out = await sharp(input)
    .rotate() // EXIF orientation (no args = auto-orient)
    .resize({
      width: MAX_IMAGE_EDGE,
      height: MAX_IMAGE_EDGE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .flatten({ background: '#ffffff' }) // flatten alpha onto opaque white
    .png()
    .toBuffer({ resolveWithObject: true });

  const upscaled = (meta.width ?? 0) > MAX_IMAGE_EDGE || (meta.height ?? 0) > MAX_IMAGE_EDGE;
  return { buffer: out.data, width: out.info.width, height: out.info.height, upgraded: upscaled };
}

/** Standardize a model output before it can enter the version tree. */
export async function normalizeOutput(
  input: Buffer,
  opts: { expectedWidth?: number; expectedHeight?: number } = {},
): Promise<NormalizedImage> {
  let decoded: { data: Buffer; info: sharp.OutputInfo };
  try {
    decoded = await sharp(input)
      .rotate()
      .flatten({ background: '#ffffff' })
      .png()
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw new ImageValidationError('INVALID_MODEL_IMAGE', '模型返回的不是可解码的图片');
  }
  let { width, height } = decoded.info;
  let buffer = decoded.data;
  if (opts.expectedWidth !== undefined && opts.expectedHeight !== undefined) {
    if (width !== opts.expectedWidth || height !== opts.expectedHeight) {
      throw new ImageValidationError(
        'OUTPUT_SIZE_MISMATCH',
        `Hard Mask 输出尺寸必须等于 base_image（期望 ${opts.expectedWidth}×${opts.expectedHeight}，实际 ${width}×${height}）`,
      );
    }
  }
  if (width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE) {
    const resized = await sharp(buffer)
      .rotate()
      .flatten({ background: '#ffffff' })
      .resize({
        width: MAX_IMAGE_EDGE,
        height: MAX_IMAGE_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .png()
      .toBuffer({ resolveWithObject: true });
    buffer = resized.data;
    width = resized.info.width;
    height = resized.info.height;
  }
  return { buffer, width, height, upgraded: false };
}

export async function imageSize(buffer: Buffer): Promise<{ width: number; height: number; hasAlpha: boolean }> {
  const meta = await sharp(buffer).metadata();
  return {
    width: meta.width ?? 0,
    height: meta.height ?? 0,
    hasAlpha: meta.hasAlpha === true,
  };
}

/** Small JPEG preview used only by the `inspect_image` vision sub-request. */
export async function previewDataUrl(buffer: Buffer, maxEdge = 768): Promise<string> {
  const jpeg = await sharp(buffer)
    .rotate()
    .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 78 })
    .toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

export interface MaskInfo {
  width: number;
  height: number;
  whitePixels: number;
  bbox: BBox;
  /** Canonical 1-channel black/white PNG (0 or 255). */
  maskPng: Buffer;
}

/**
 * Validate a client mask: PNG, pixel-identical dimensions to the standardized
 * version, at least one white pixel. Threshold anti-aliased edges (>127 → white)
 * and compute the normalized bounding box server-side.
 */
export async function normalizeMask(
  maskPng: Buffer,
  expected: { width: number; height: number },
): Promise<MaskInfo> {
  if (maskPng.length < 8 || maskPng.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new ImageValidationError('MASK_NOT_PNG', 'mask 必须是 PNG');
  }
  let meta: sharp.Metadata;
  try {
    meta = await sharp(maskPng).metadata();
  } catch {
    throw new ImageValidationError('MASK_INVALID', 'mask 无法解码');
  }
  if (meta.format !== 'png') throw new ImageValidationError('MASK_NOT_PNG', 'mask 必须是 PNG');
  if (meta.width !== expected.width || meta.height !== expected.height) {
    throw new ImageValidationError(
      'MASK_SIZE_MISMATCH',
      `mask 尺寸 ${meta.width}×${meta.height} 与版本图 ${expected.width}×${expected.height} 不一致`,
    );
  }
  const { data, info } = await sharp(maskPng)
    .removeAlpha()
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const width = info.width;
  const height = info.height;
  const binary = Buffer.alloc(width * height);
  let whitePixels = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let i = 0; i < binary.length; i++) {
    const white = data[i] > 127;
    binary[i] = white ? 255 : 0;
    if (white) {
      whitePixels++;
      const x = i % width;
      const y = Math.floor(i / width);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (whitePixels === 0) {
    throw new ImageValidationError('MASK_EMPTY', 'mask 至少需要 1 个白色像素');
  }
  const canonical = await sharp(binary, { raw: { width, height, channels: 1 } }).png().toBuffer();
  return {
    width,
    height,
    whitePixels,
    bbox: {
      x0: minX / width,
      y0: minY / height,
      x1: (maxX + 1) / width,
      y1: (maxY + 1) / height,
    },
    maskPng: canonical,
  };
}

export async function normalizeAnnotated(
  annotatedPng: Buffer,
  expected: { width: number; height: number },
): Promise<Buffer> {
  if (annotatedPng.length < 8 || annotatedPng.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new ImageValidationError('ANNOTATED_NOT_PNG', 'annotated_png 必须是 PNG');
  }
  const meta = await sharp(annotatedPng).metadata();
  if (meta.width !== expected.width || meta.height !== expected.height) {
    throw new ImageValidationError(
      'ANNOTATED_SIZE_MISMATCH',
      `annotated_png 尺寸 ${meta.width}×${meta.height} 与版本图 ${expected.width}×${expected.height} 不一致`,
    );
  }
  return sharp(annotatedPng).removeAlpha().flatten({ background: '#ffffff' }).png().toBuffer();
}

/**
 * Official Hard Mask input requirements (Nano Banana 3):
 * opaque base image, 512×512 … 2K, aspect ratio ≤ 8:1, lossless PNG mask with
 * identical dimensions and at least one white (>127) pixel.
 */
export function validateHardMaskInput(
  base: { width: number; height: number; hasAlpha: boolean; mime: string },
  mask: { width: number; height: number; whitePixels: number },
): void {
  if (base.mime !== 'image/png') {
    throw new ImageValidationError('BASE_NOT_PNG', 'Hard Mask 的 base_image 必须是 PNG');
  }
  if (base.hasAlpha) {
    throw new ImageValidationError('BASE_HAS_ALPHA', 'Hard Mask 的 base_image 必须是不透明图像');
  }
  if (base.width < MIN_HARD_MASK_EDGE || base.height < MIN_HARD_MASK_EDGE) {
    throw new ImageValidationError(
      'BASE_TOO_SMALL',
      `Hard Mask 的 base_image 每边至少 ${MIN_HARD_MASK_EDGE}px（当前 ${base.width}×${base.height}）`,
    );
  }
  if (base.width > MAX_IMAGE_EDGE || base.height > MAX_IMAGE_EDGE) {
    throw new ImageValidationError(
      'BASE_TOO_LARGE',
      `Hard Mask 的 base_image 每边最多 ${MAX_IMAGE_EDGE}px（当前 ${base.width}×${base.height}）`,
    );
  }
  if (Math.max(base.width / base.height, base.height / base.width) > MAX_HARD_MASK_ASPECT) {
    throw new ImageValidationError('BASE_ASPECT_RATIO', 'Hard Mask 的 base_image 长宽比不能超过 8:1');
  }
  if (mask.width !== base.width || mask.height !== base.height) {
    throw new ImageValidationError('MASK_SIZE_MISMATCH', 'mask 必须与 base_image 像素级同尺寸');
  }
  if (mask.whitePixels < 1) {
    throw new ImageValidationError('MASK_EMPTY', 'mask 至少需要 1 个白色像素');
  }
}

export function clampBBox(value: unknown): BBox | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const nums = [v.x0, v.y0, v.x1, v.y1].map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const [x0, y0, x1, y1] = nums;
  if (x0 < 0 || y0 < 0 || x1 > 1 || y1 > 1 || x1 <= x0 || y1 <= y0) return null;
  return { x0, y0, x1, y1 };
}
