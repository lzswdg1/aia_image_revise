import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import type { FastifyInstance } from 'fastify';
import { buildServer, type ServerBundle } from '../src/server.ts';

export interface TestContext {
  bundle: ServerBundle;
  app: FastifyInstance;
  dataDir: string;
}

export async function createTestContext(
  envOverrides: Record<string, string> = {},
  extra: { llm?: import('../src/llm.ts').Orchestrator; backend?: import('../src/types.ts').ImageBackend } = {},
): Promise<TestContext> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-image-agent-test-'));
  const bundle = await buildServer({
    env: {
      LLM_PROVIDER: 'fixture',
      IMAGE_BACKEND: 'fixture',
      DATA_DIR: dataDir,
      ...envOverrides,
    },
    ...extra,
  });
  return { bundle, app: bundle.app, dataDir };
}

export const TWO_CUPS_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768">
  <defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0%" stop-color="#dbeafe"/><stop offset="100%" stop-color="#93c5fd"/>
  </linearGradient></defs>
  <rect width="1024" height="768" fill="url(#bg)"/>
  <rect x="0" y="560" width="1024" height="208" fill="#cbd5e1"/>
  <text x="380" y="70" font-family="Helvetica, Arial, sans-serif" font-size="42" fill="#1e3a8a">two cups · fixture upload</text>
  <g id="left-cup">
    <ellipse cx="270" cy="520" rx="110" ry="22" fill="#64748b" opacity="0.35"/>
    <path d="M170 300 h200 l-24 210 h-152 z" fill="#ffffff" stroke="#334155" stroke-width="6"/>
    <path d="M370 330 q90 40 0 140" fill="none" stroke="#334155" stroke-width="16"/>
    <text x="240" y="430" font-family="Helvetica, Arial, sans-serif" font-size="36" fill="#475569">L</text>
  </g>
  <g id="right-cup">
    <ellipse cx="770" cy="520" rx="110" ry="22" fill="#64748b" opacity="0.35"/>
    <path d="M670 300 h200 l-24 210 h-152 z" fill="#3b82f6" stroke="#1e3a8a" stroke-width="6"/>
    <path d="M870 330 q90 40 0 140" fill="none" stroke="#1e3a8a" stroke-width="16"/>
    <text x="740" y="430" font-family="Helvetica, Arial, sans-serif" font-size="36" fill="#e0f2fe">R</text>
  </g>
</svg>`;

export async function makeTwoCupsPng(): Promise<Buffer> {
  return sharp(Buffer.from(TWO_CUPS_SVG)).png().toBuffer();
}

export function makeRectSvg(
  width: number,
  height: number,
  rect: { x0: number; y0: number; x1: number; y1: number },
  background = '#000000',
  color = '#ffffff',
): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="${background}"/>
    <rect x="${rect.x0}" y="${rect.y0}" width="${rect.x1 - rect.x0}" height="${rect.y1 - rect.y0}" fill="${color}"/>
  </svg>`;
}

export const RIGHT_CUP_RECT = { x0: 660, y0: 280, x1: 920, y1: 520 };

export async function makeSelectionPayload(
  sourcePng: Buffer,
  width: number,
  height: number,
  rect = RIGHT_CUP_RECT,
) {
  const maskPng = await sharp(
    Buffer.from(makeRectSvg(width, height, rect)),
  )
    .png()
    .toBuffer();
  // Hide the black background of the overlay via a true transparent RGBA layer.
  const rgba = await sharp(Buffer.from(makeRectSvg(width, height, rect)))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const data = rgba.data;
  for (let i = 0; i < data.length; i += 4) {
    const white = data[i] > 127;
    data[i] = 239;
    data[i + 1] = 68;
    data[i + 2] = 68;
    data[i + 3] = white ? 122 : 0;
  }
  const transparentOverlay = await sharp(data, {
    raw: { width, height, channels: 4 },
  })
    .png()
    .toBuffer();
  const annotated = await sharp(sourcePng)
    .composite([{ input: transparentOverlay }])
    .removeAlpha()
    .flatten({ background: '#ffffff' })
    .png()
    .toBuffer();
  return {
    maskPng,
    annotatedPng: annotated,
    bbox: {
      x0: rect.x0 / width,
      y0: rect.y0 / height,
      x1: rect.x1 / width,
      y1: rect.y1 / height,
    },
  };
}

export async function uploadDocument(app: FastifyInstance, png: Buffer, name = 'test.png') {
  const response = await app.inject({
    method: 'POST',
    url: '/api/documents',
    payload: { name, dataBase64: png.toString('base64') },
  });
  if (response.statusCode !== 200) throw new Error(`upload failed: ${response.body}`);
  return response.json().document;
}

export async function getDocument(app: FastifyInstance, docId: string) {
  const response = await app.inject({ method: 'GET', url: `/api/documents/${docId}` });
  if (response.statusCode !== 200) throw new Error(response.body);
  return response.json().document;
}

export async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  label = 'condition',
  timeoutMs = 8000,
): Promise<T> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await probe();
      if (value) return value as T;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timeout waiting for ${label}${lastError ? `: ${String(lastError)}` : ''}`);
}

export async function waitForTurnEnd(app: FastifyInstance, docId: string, turnId: string) {
  const doc = await waitFor(async () => {
    const current = await getDocument(app, docId);
    const turn = current.turns.find((t: { id: string }) => t.id === turnId);
    return turn && turn.status !== 'running' ? current : null;
  }, `turn ${turnId} end`);
  return doc.turns.find((t: { id: string }) => t.id === turnId);
}

export async function runTurn(app: FastifyInstance, docId: string, message: string) {
  const response = await app.inject({
    method: 'POST',
    url: `/api/documents/${docId}/turns`,
    payload: { message },
  });
  if (response.statusCode !== 200) throw new Error(`turn failed: ${response.body}`);
  const body = response.json();
  const turn = await waitForTurnEnd(app, docId, body.turnId);
  const document = await getDocument(app, docId);
  return { turn, document };
}

export function closeContext(ctx: TestContext) {
  return ctx.app.close();
}
