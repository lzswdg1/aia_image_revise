import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  ImageValidationError,
  normalizeMask,
  normalizeUpload,
  validateHardMaskInput,
} from '../src/image-utils.ts';
import { makeRectSvg, makeSelectionPayload, makeTwoCupsPng } from './helpers.ts';

test('upload standardization: EXIF orientation, ≤2K proportional downscale, opaque PNG', async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="2000">
    <rect width="100%" height="100%" fill="#ff0000"/>
    <rect x="0" y="0" width="1000" height="2000" fill="#0000ff"/>
  </svg>`;
  const input = await sharp(Buffer.from(svg))
    .jpeg({ quality: 80 })
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const result = await normalizeUpload(input);
  // EXIF orientation 6 rotates 4000×2000 into 2000×4000, then ≤2K → 1024×2048.
  assert.equal(result.width, 1024);
  assert.equal(result.height, 2048);
  assert.ok(Math.max(result.width, result.height) <= 2048);

  const meta = await sharp(result.buffer).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.hasAlpha, false);
  // After orientation correction (90° clockwise), the blue strip that was the
  // left 1000px becomes the top quarter of the normalized portrait image.
  const { data, info } = await sharp(result.buffer).raw().toBuffer({ resolveWithObject: true });
  const topLeft = [0, 10];
  const topIndex = (topLeft[1]! * info.width + topLeft[0]!) * info.channels;
  assert.ok(data[topIndex + 2]! > 200 && data[topIndex]! < 80, 'top-left should be blue');
  const bottomLeft = [0, info.height - 10];
  const index = (bottomLeft[1]! * info.width + bottomLeft[0]!) * info.channels;
  assert.ok(data[index]! > 200 && data[index + 2]! < 80, 'bottom-left should be red');
});

test('upload standardization flattens alpha onto white', async () => {
  const width = 64;
  const height = 48;
  const raw = Buffer.alloc(width * height * 4);
  // Entirely transparent except a red 10×10 square in the center.
  for (let y = 20; y < 30; y++) {
    for (let x = 27; x < 37; x++) {
      const i = (y * width + x) * 4;
      raw[i] = 255;
      raw[i + 1] = 0;
      raw[i + 2] = 0;
      raw[i + 3] = 255;
    }
  }
  const transparent = await sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
  const result = await normalizeUpload(transparent);
  assert.equal(result.width, width);
  assert.equal(result.height, height);
  const meta = await sharp(result.buffer).metadata();
  assert.equal(meta.hasAlpha, false);
  const { data, info } = await sharp(result.buffer).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.channels, 3);
  const corner = [0, 0];
  const ci = corner[1]! * info.width * info.channels + corner[0]! * info.channels;
  assert.deepEqual([data[ci], data[ci + 1], data[ci + 2]], [255, 255, 255]);
  const center = [32, 25];
  const mi = (center[1]! * info.width + center[0]!) * info.channels;
  assert.ok(data[mi]! > 200 && data[mi + 2]! < 30);
});

test('upload standardization: a 4096×2048 image becomes 2048×1024', async () => {
  const big = await sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="4096" height="2048"><rect width="100%" height="100%" fill="#22c55e"/></svg>`,
    ),
  )
    .png()
    .toBuffer();
  const result = await normalizeUpload(big);
  assert.equal(result.width, 2048);
  assert.equal(result.height, 1024);
  assert.equal((await sharp(result.buffer).metadata()).hasAlpha, false);
});

test('mask normalization threshold, bbox, white pixel count and PNG check', async () => {
  const source = await makeTwoCupsPng();
  const payload = await makeSelectionPayload(source, 1024, 768);
  const mask = await normalizeMask(payload.maskPng, { width: 1024, height: 768 });
  assert.equal(mask.whitePixels, (920 - 660) * (520 - 280));
  assert.ok(Math.abs(mask.bbox.x0 - payload.bbox.x0) < 1e-9);
  assert.ok(Math.abs(mask.bbox.y1 - payload.bbox.y1) < 1e-9);
  assert.equal(mask.maskPng.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const meta = await sharp(mask.maskPng).metadata();
  assert.equal(meta.width, 1024);
  assert.equal(meta.height, 768);

  // Anti-aliased grayscale values: exactly >127 becomes white.
  const gray = await sharp(Buffer.from([127, 128, 255, 0]), {
    raw: { width: 4, height: 1, channels: 1 },
  })
    .png()
    .toBuffer();
  const normalized = await normalizeMask(gray, { width: 4, height: 1 });
  assert.equal(normalized.whitePixels, 2);
  assert.ok(Math.abs(normalized.bbox.x0 - 0.25) < 1e-9);
  assert.ok(Math.abs(normalized.bbox.x1 - 0.75) < 1e-9);
});

test('mask validation rejects empty masks, wrong size and non-PNG files', async () => {
  const allBlack = await sharp(Buffer.from(makeRectSvg(1024, 768, { x0: 0, y0: 0, x1: 0, y1: 0 })))
    .png()
    .toBuffer();
  await assert.rejects(
    () => normalizeMask(allBlack, { width: 1024, height: 768 }),
    (error: unknown) => error instanceof ImageValidationError && error.code === 'MASK_EMPTY',
  );
  const wrong = await sharp(Buffer.from(makeRectSvg(100, 100, { x0: 10, y0: 10, x1: 20, y1: 20 })))
    .png()
    .toBuffer();
  await assert.rejects(
    () => normalizeMask(wrong, { width: 1024, height: 768 }),
    (error: unknown) => error instanceof ImageValidationError && error.code === 'MASK_SIZE_MISMATCH',
  );
  const jpeg = await sharp(Buffer.from(makeRectSvg(1024, 768, { x0: 10, y0: 10, x1: 20, y1: 20 })))
    .jpeg()
    .toBuffer();
  await assert.rejects(
    () => normalizeMask(jpeg, { width: 1024, height: 768 }),
    (error: unknown) => error instanceof ImageValidationError && error.code === 'MASK_NOT_PNG',
  );
});

test('hard mask input validation enforces official opaque/2K/size/white-pixel constraints', () => {
  const base = { width: 1024, height: 768, hasAlpha: false, mime: 'image/png' };
  const mask = { width: 1024, height: 768, whitePixels: 10 };
  assert.doesNotThrow(() => validateHardMaskInput(base, mask));
  assert.throws(
    () => validateHardMaskInput({ ...base, hasAlpha: true }, mask),
    (error: unknown) => error instanceof ImageValidationError && error.code === 'BASE_HAS_ALPHA',
  );
  assert.throws(
    () => validateHardMaskInput({ ...base, width: 4096, height: 2160 }, { ...mask, width: 4096, height: 2160 }),
    (error: unknown) => error instanceof ImageValidationError && error.code === 'BASE_TOO_LARGE',
  );
  assert.throws(
    () => validateHardMaskInput({ ...base, width: 400, height: 300 }, { ...mask, width: 400, height: 300 }),
    (error: unknown) => error instanceof ImageValidationError && error.code === 'BASE_TOO_SMALL',
  );
  assert.throws(
    () => validateHardMaskInput(base, { ...mask, width: 1023 }),
    (error: unknown) => error instanceof ImageValidationError && error.code === 'MASK_SIZE_MISMATCH',
  );
  assert.throws(
    () => validateHardMaskInput(base, { ...mask, whitePixels: 0 }),
    (error: unknown) => error instanceof ImageValidationError && error.code === 'MASK_EMPTY',
  );
});
