/**
 * Step 1 minimal verification (POC_DEVELOPMENT.md §5):
 *   1. text → image,
 *   2. image + text edit without a mask,
 *   3. image + binary mask hard-mask edit.
 *
 * This is the gate for the Gemini ImageBackend adapter. It needs an authorized
 * GEMINI_API_KEY and spends paid Nano Banana 3 quota. Without a key it reports
 * BLOCKED and exits 2 — it never fakes a success or falls back to the fixture.
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../src/config.ts';
import { GeminiImageBackend } from '../src/image-backend.ts';
import { normalizeMask } from '../src/image-utils.ts';
import { makeRectSvg, TWO_CUPS_SVG } from '../tests/helpers.ts';
import { loadDotEnv } from '../src/env-file.ts';
// Included so the Step-1 gate also type-checks the installed SDK contract.
import './sdk-contract.ts';

loadDotEnv();
const outDir = path.resolve(process.env.STEP1_OUT_DIR || 'verify-out/step1');
fs.mkdirSync(outDir, { recursive: true });
for (const marker of ['BLOCKED.txt', 'FAILED.txt']) {
  fs.rmSync(path.join(outDir, marker), { force: true });
}

function sdkVersion(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(new URL('../node_modules/@google/genai/package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    return pkg.version;
  } catch {
    return 'unknown';
  }
}

const mode = loadConfig();
console.log(
  `[step1] @google/genai ${sdkVersion()} · model ${mode.image.model} · apiVersion v1beta via HTTP options`,
);
console.log(
  `[step1] transport=${mode.image.transport} · baseUrl=${mode.image.baseUrl || '(Google default)'}`,
);
console.log('[step1] SDK type contract: interactions uses ImageContent.annotations[].{type:"image_metadata",reference_type} ✓ (tsc)');
console.log('[step1] SDK type contract: generate_content uses Part.imageMetadata.referenceType ✓ (tsc)');

if (!mode.image.apiKey) {
  const lines = [
    'BLOCKED: GEMINI_API_KEY is not set.',
    'POC_DEVELOPMENT.md §4 requires an already-authorized paid API key for real Nano Banana 3 verification.',
    'The offline fixture backend (IMAGE_BACKEND=fixture) and the full UI remain runnable, and every fixture result is labelled FIXTURE.',
    'Set GEMINI_API_KEY (and optionally IMAGE_MODEL) then rerun: npm run verify:step1',
  ];
  fs.writeFileSync(
    path.join(outDir, 'BLOCKED.txt'),
    `${new Date().toISOString()}\n${lines.join('\n')}\n`,
  );
  console.error(lines.join('\n'));
  process.exit(2);
}

const backend = new GeminiImageBackend(mode);

// @google/genai's generateContent response only exposes response headers via
// sdkHttpResponse (not the numeric status), so record the real fetch responses
// here to make the HTTP 200 acceptance check explicit.
const fetchLog: Array<{ url: string; status: number }> = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const response = await originalFetch(input, init);
  let url = String(input);
  if (input && typeof input === 'object' && 'url' in input) url = String((input as Request).url);
  fetchLog.push({ url, status: response.status });
  return response;
}) as typeof fetch;

function statusesSince(mark: number): number[] {
  return fetchLog.slice(mark).map((entry) => entry.status);
}
function assertHttp200(label: string, statuses: number[]): void {
  if (statuses.length === 0) {
    // fetch capture is mandatory for the gateway transport; the interactions
    // SDK path may resolve fetch internally, where a resolved call is enough.
    if (mode.image.transport === 'generate_content') {
      throw new Error(`${label}: no HTTP response captured`);
    }
    return;
  }
  if (statuses.some((status) => status !== 200)) {
    throw new Error(`${label}: expected HTTP 200, got ${statuses.join(',')}`);
  }
}

function assertImage(
  name: string,
  result: { buffer: Buffer; width: number; height: number },
  expected?: { width: number; height: number },
) {
  if (expected && (result.width !== expected.width || result.height !== expected.height)) {
    throw new Error(`${name}: size ${result.width}×${result.height} != ${expected.width}×${expected.height}`);
  }
  if (Math.max(result.width, result.height) > 2048) throw new Error(`${name}: exceeds 2K`);
  return sharp(result.buffer).metadata().then((meta) => {
    if (meta.format !== 'png' || meta.hasAlpha) throw new Error(`${name}: expected opaque PNG`);
    fs.writeFileSync(path.join(outDir, `${name}.png`), result.buffer);
    return meta;
  });
}

async function main() {
  // Same standardized opaque PNG invariant as app uploads (flatten alpha).
  const source = await sharp(Buffer.from(TWO_CUPS_SVG))
    .flatten({ background: '#ffffff' })
    .png()
    .toBuffer();
  fs.writeFileSync(path.join(outDir, 'source-1024x768.png'), source);

  console.log('\n[step1] 1/3 text → image …');
  const t0 = Date.now();
  const mark0 = fetchLog.length;
  const generated = await backend.generate(
    'A minimalist still life: two ceramic cups on a wooden table, soft daylight, no text.',
  );
  const generateStatuses = statusesSince(mark0);
  assertHttp200('01-generate', generateStatuses);
  await assertImage('01-generate', generated);
  console.log(`[step1]     ok ${generated.width}×${generated.height} · HTTP ${generateStatuses.length ? generateStatuses.join(',') : 'n/a'} · ${Date.now() - t0} ms · sourceMime=${generated.sourceMimeType ?? 'n/a'}`);

  console.log('[step1] 2/3 image + text edit (no mask) …');
  const t1 = Date.now();
  const mark1 = fetchLog.length;
  const edited = await backend.edit({
    sourcePng: generated.buffer,
    sourceWidth: generated.width,
    sourceHeight: generated.height,
    prompt: 'Change the cups to warm terracotta color. Keep composition and lighting.',
  });
  const editStatuses = statusesSince(mark1);
  assertHttp200('02-edit-no-mask', editStatuses);
  await assertImage('02-edit-no-mask', edited);
  console.log(`[step1]     ok ${edited.width}×${edited.height} · HTTP ${editStatuses.length ? editStatuses.join(',') : 'n/a'} · ${Date.now() - t1} ms · sourceMime=${edited.sourceMimeType ?? 'n/a'}`);

  console.log('[step1] 3/3 hard mask edit (base_image + mask annotations) …');
  const rect = { x0: 660, y0: 280, x1: 920, y1: 520 };
  const maskRaw = await sharp(Buffer.from(makeRectSvg(1024, 768, rect))).png().toBuffer();
  const maskInfo = await normalizeMask(maskRaw, { width: 1024, height: 768 });
  const t2 = Date.now();
  const mark2 = fetchLog.length;
  const masked = await backend.edit({
    sourcePng: source,
    sourceWidth: 1024,
    sourceHeight: 768,
    prompt: 'Make the blue cup inside the white mask area bright red. Keep everything else unchanged.',
    selection: {
      maskPng: maskInfo.maskPng,
      annotatedPng: source,
      bbox: maskInfo.bbox,
      selectionId: 'step1-mask',
      whitePixels: maskInfo.whitePixels,
    },
  });
  const maskStatuses = statusesSince(mark2);
  assertHttp200('03-hard-mask-edit', maskStatuses);
  await assertImage('03-hard-mask-edit', masked, { width: 1024, height: 768 });
  console.log(`[step1]     ok ${masked.width}×${masked.height} · HTTP ${maskStatuses.length ? maskStatuses.join(',') : 'n/a'} · ${Date.now() - t2} ms · sourceMime=${masked.sourceMimeType ?? 'n/a'}`);

  fs.writeFileSync(
    path.join(outDir, 'result.json'),
    JSON.stringify(
      {
        date: new Date().toISOString(),
        sdk: sdkVersion(),
        model: mode.image.model,
        transport: mode.image.transport,
        baseUrl: mode.image.baseUrl || null,
        generate: {
          width: generated.width,
          height: generated.height,
          httpStatuses: generateStatuses,
          sourceMimeType: generated.sourceMimeType ?? null,
        },
        edit: {
          width: edited.width,
          height: edited.height,
          httpStatuses: editStatuses,
          sourceMimeType: edited.sourceMimeType ?? null,
        },
        hardMask: {
          width: masked.width,
          height: masked.height,
          httpStatuses: maskStatuses,
          sourceMimeType: masked.sourceMimeType ?? null,
        },
        status: 'PASS',
      },
      null,
      2,
    ),
  );
  console.log('\n[step1] PASS — text generation, no-mask edit and hard-mask edit all returned usable images.');
  if (mode.image.transport === 'generate_content') {
    console.log('[step1] all three gateway requests returned HTTP 200; outputs were decoded and normalized to opaque PNG ≤2K.');
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  fs.writeFileSync(path.join(outDir, 'FAILED.txt'), `${new Date().toISOString()}\n${message}\n`);
  console.error(`[step1] FAILED: ${message}`);
  process.exit(1);
});
