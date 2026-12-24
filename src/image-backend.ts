import sharp from 'sharp';
import {
  GoogleGenAI,
  ImageReferenceType,
  type GenerateContentConfig,
  type GenerateContentResponse,
  type ImageContent,
  type Part,
  type TextContent,
} from '@google/genai';
import type { AppConfig } from './config.ts';
import {
  ImageValidationError,
  MAX_IMAGE_EDGE,
  normalizeOutput,
  validateHardMaskInput,
} from './image-utils.ts';
import type { ImageBackend, ImageBackendResult, ImageEditInput } from './types.ts';

export class ImageBackendError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const HARD_MASK_TEXT_SUFFIX =
  ' Only modify the white pixels of the mask and keep every pixel outside the mask unchanged.';

/**
 * Real Gemini image execution through the official @google/genai SDK.
 *
 * Step-1 verification (scripts/step1-verify.ts) is the gate for this adapter. The
 * Two transports share this adapter, selected by GEMINI_TRANSPORT:
 *   - interactions (default, Google direct): ImageContent.annotations[] with
 *     { type: "image_metadata", reference_type: "base_image" | "mask" };
 *   - generate_content (AIHubMix passthrough / GEMINI_BASE_URL): Part.imageMetadata
 *     with { referenceType: ImageReferenceType.BASE_IMAGE | MASK }.
 * `scripts/sdk-contract.ts` pins both SDK shapes with compile-time assertions.
 */
export class GeminiImageBackend implements ImageBackend {
  readonly id = 'gemini' as const;
  readonly selectionMode = 'binary_mask' as const;
  readonly model: string;
  readonly configured: boolean;
  readonly transport: 'interactions' | 'generate_content';
  private readonly client: GoogleGenAI | null;

  constructor(config: AppConfig) {
    this.model = config.image.model;
    this.configured = Boolean(config.image.apiKey);
    this.transport = config.image.transport;
    this.client = this.configured
      ? new GoogleGenAI({
          apiKey: config.image.apiKey,
          httpOptions: {
            apiVersion: 'v1beta',
            ...(config.image.baseUrl ? { baseUrl: config.image.baseUrl } : {}),
          },
        })
      : null;
  }

  private requireClient(): GoogleGenAI {
    if (!this.client) {
      throw new ImageBackendError('IMAGE_BACKEND_NOT_CONFIGURED', '未设置 GEMINI_API_KEY，Gemini 图像后端不可用');
    }
    return this.client;
  }

  async generate(prompt: string): Promise<ImageBackendResult> {
    const ai = this.requireClient();
    if (this.transport === 'generate_content') {
      return this.generateContent(ai, [{ text: prompt }], prompt);
    }
    const interaction = await this.call(ai, {
      model: this.model,
      input: [{ type: 'text', text: prompt }],
      response_format: { type: 'image', mime_type: 'image/png', image_size: '1K' },
    });
    return this.extract(interaction, prompt);
  }

  async edit(input: ImageEditInput): Promise<ImageBackendResult> {
    const ai = this.requireClient();
    if (input.selection) await this.assertHardMaskInput(input);

    if (this.transport === 'generate_content') {
      if (!input.selection) {
        const parts: Part[] = [
          { inlineData: { mimeType: 'image/png', data: input.sourcePng.toString('base64') } },
          { text: input.prompt },
        ];
        return this.generateContent(ai, parts, input.prompt);
      }
      // generateContent puts the role on Part.imageMetadata.referenceType.
      // Order is fixed: base_image image, mask image, text instruction.
      const parts: Part[] = [
        {
          inlineData: { mimeType: 'image/png', data: input.sourcePng.toString('base64') },
          imageMetadata: { referenceType: ImageReferenceType.BASE_IMAGE },
        },
        {
          inlineData: { mimeType: 'image/png', data: input.selection.maskPng.toString('base64') },
          imageMetadata: { referenceType: ImageReferenceType.MASK },
        },
        { text: input.prompt + HARD_MASK_TEXT_SUFFIX },
      ];
      return this.generateContent(ai, parts, input.prompt, {
        expectedWidth: input.sourceWidth,
        expectedHeight: input.sourceHeight,
      });
    }

    const baseData = input.sourcePng.toString('base64');
    const blocks: Array<ImageContent | TextContent> = [];

    if (input.selection) {
      blocks.push(
        {
          type: 'image',
          mime_type: 'image/png',
          data: baseData,
          annotations: [{ type: 'image_metadata', reference_type: 'base_image' }],
        },
        {
          type: 'image',
          mime_type: 'image/png',
          data: input.selection.maskPng.toString('base64'),
          annotations: [{ type: 'image_metadata', reference_type: 'mask' }],
        },
        { type: 'text', text: input.prompt + HARD_MASK_TEXT_SUFFIX },
      );
      const interaction = await this.call(ai, {
        model: this.model,
        input: blocks,
        // Hard Mask output is locked to the base_image dimensions: do not ask for
        // a different output size here (1K/2K resizing of a masked edit is invalid).
        response_format: { type: 'image', mime_type: 'image/png' },
      });
      return this.extract(interaction, input.prompt, {
        expectedWidth: input.sourceWidth,
        expectedHeight: input.sourceHeight,
      });
    }

    blocks.push(
      { type: 'image', mime_type: 'image/png', data: baseData },
      { type: 'text', text: input.prompt },
    );
    const interaction = await this.call(ai, {
      model: this.model,
      input: blocks,
      response_format: { type: 'image', mime_type: 'image/png', image_size: '1K' },
    });
    return this.extract(interaction, input.prompt);
  }

  /** Official Hard Mask input constraints, shared by both transports. */
  private async assertHardMaskInput(input: ImageEditInput): Promise<void> {
    if (!input.selection) return;
    const baseMeta = await sharp(input.sourcePng).metadata();
    const maskWidth = input.selection.maskPng.readUInt32BE(16);
    const maskHeight = input.selection.maskPng.readUInt32BE(20);
    validateHardMaskInput(
      {
        width: baseMeta.width ?? 0,
        height: baseMeta.height ?? 0,
        hasAlpha: baseMeta.hasAlpha === true,
        mime: 'image/png',
      },
      {
        width: maskWidth,
        height: maskHeight,
        whitePixels: input.selection.whitePixels,
      },
    );
    if (maskWidth !== input.sourceWidth || maskHeight !== input.sourceHeight) {
      throw new ImageBackendError('MASK_SIZE_MISMATCH', 'mask 必须与 base_image 像素级同尺寸');
    }
  }

  /**
   * GEMINI_TRANSPORT=generate_content path (AIHubMix native passthrough).
   * The SDK still supplies the gateway baseUrl + v1beta + x-goog-api-key header.
   */
  private async generateContent(
    ai: GoogleGenAI,
    parts: Part[],
    prompt: string,
    expected?: { expectedWidth: number; expectedHeight: number },
  ): Promise<ImageBackendResult> {
    const config: GenerateContentConfig = {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { imageSize: '1K' },
    };
    let response: GenerateContentResponse;
    try {
      response = await ai.models.generateContent({
        model: this.model,
        contents: [{ role: 'user', parts }],
        config,
      });
    } catch (error) {
      throw this.wrapError(error, 'Gemini generateContent 调用失败');
    }

    const httpStatus = response.sdkHttpResponse?.responseInternal?.status;
    const candidate = response.candidates?.[0];
    const responseParts = candidate?.content?.parts ?? [];
    const imagePart = responseParts.find(
      (part) =>
        typeof part.inlineData?.data === 'string' &&
        part.inlineData.data.length > 0 &&
        typeof part.inlineData.mimeType === 'string' &&
        part.inlineData.mimeType.startsWith('image/'),
    );
    if (!imagePart?.inlineData?.data) {
      const text = (response.text ?? '').trim().slice(0, 300);
      const finish = candidate?.finishReason ? ` finishReason=${String(candidate.finishReason)}` : '';
      const mimeTypes = responseParts
        .map((part) => part.inlineData?.mimeType)
        .filter(Boolean)
        .join(', ');
      throw new ImageBackendError(
        'NO_IMAGE_OUTPUT',
        `Gemini generateContent 未返回图片 part${finish}${mimeTypes ? `（inlineData mime: ${mimeTypes}）` : ''}${text ? `: ${text}` : ''}`,
      );
    }
    const sourceMimeType = imagePart.inlineData.mimeType!;
    const raw = Buffer.from(imagePart.inlineData.data, 'base64');
    let normalized;
    try {
      normalized = await normalizeOutput(raw, expected);
    } catch (error) {
      if (error instanceof ImageValidationError) {
        throw new ImageBackendError(error.code, error.message);
      }
      throw error;
    }
    return {
      buffer: normalized.buffer,
      mime: 'image/png',
      width: normalized.width,
      height: normalized.height,
      httpStatus,
      sourceMimeType,
      transport: 'generate_content',
    };
  }

  private wrapError(error: unknown, prefix: string): ImageBackendError {
    const err = error as { message?: string; status?: number; error?: { message?: string; status?: string } };
    const message = err.error?.message || err.message || String(error);
    const status = err.status ?? '';
    const code =
      /INVALID_ARGUMENT/.test(message) || err.error?.status === 'INVALID_ARGUMENT'
        ? 'INVALID_ARGUMENT'
        : 'IMAGE_API_ERROR';
    return new ImageBackendError(code, `${prefix}${status ? ` (${status})` : ''}: ${message}`);
  }

  private async call(ai: GoogleGenAI, body: Parameters<GoogleGenAI['interactions']['create']>[0]): Promise<unknown> {
    try {
      return await ai.interactions.create(body);
    } catch (error) {
      throw this.wrapError(error, 'Gemini 图像调用失败');
    }
  }

  private async extract(
    interaction: unknown,
    prompt: string,
    expected?: { expectedWidth: number; expectedHeight: number },
  ): Promise<ImageBackendResult> {
    const value = interaction as {
      output_image?: { data?: string; mime_type?: string };
      steps?: Array<{ type?: string; content?: Array<{ type?: string; data?: string; mime_type?: string }> }>;
    };
    let b64 = value.output_image?.data;
    if (!b64 && Array.isArray(value.steps)) {
      for (const step of value.steps) {
        if (step.type === 'model_output' && Array.isArray(step.content)) {
          for (const block of step.content) {
            if (block.type === 'image' && block.data) b64 = block.data;
          }
        }
      }
    }
    if (!b64) {
      throw new ImageBackendError('NO_IMAGE_OUTPUT', `Gemini 未返回图片（prompt: ${prompt.slice(0, 80)}）`);
    }
    const raw = Buffer.from(b64, 'base64');
    let normalized;
    try {
      normalized = await normalizeOutput(raw, expected);
    } catch (error) {
      if (error instanceof ImageValidationError) {
        throw new ImageBackendError(error.code, error.message);
      }
      throw error;
    }
    return {
      buffer: normalized.buffer,
      mime: 'image/png',
      width: normalized.width,
      height: normalized.height,
      transport: 'interactions',
    };
  }
}

/* ------------------------------------------------------------------ */
/* Deterministic offline fixture backend (clearly labelled, no API).   */
/* ------------------------------------------------------------------ */

const COLORS: Array<[RegExp, string]> = [
  [/黄|yellow/i, '#f2c94c'],
  [/红|red/i, '#e74c3c'],
  [/蓝|blue/i, '#3498db'],
  [/绿|green/i, '#27ae60'],
  [/紫|purple/i, '#9b59b6'],
  [/橙|orange/i, '#e67e22'],
  [/白|white/i, '#ffffff'],
  [/黑|black/i, '#1f1f1f'],
];

function pickColor(prompt: string): string {
  for (const [pattern, color] of COLORS) if (pattern.test(prompt)) return color;
  return '#7aa2f7';
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fixture backend: paints synthetic gradients and tints using sharp. It proves the
 * full tool/canvas/version loop without network or API quota. Results are always
 * marked fixture=true in tool traces and the UI shows an offline-fixture banner.
 */
export class FixtureImageBackend implements ImageBackend {
  readonly id = 'fixture' as const;
  readonly selectionMode = 'binary_mask' as const;
  readonly model = 'fixture-image-backend';
  readonly configured = true;
  private readonly delayMs: number;

  constructor(delayMs: number) {
    this.delayMs = delayMs;
  }

  async generate(prompt: string): Promise<ImageBackendResult> {
    if (this.delayMs > 0) await sleep(this.delayMs);
    const width = 1024;
    const height = 768;
    const color = pickColor(prompt);
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`,
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`,
      `<stop offset="0%" stop-color="#0f172a"/><stop offset="100%" stop-color="${color}"/></linearGradient></defs>`,
      `<rect width="100%" height="100%" fill="url(#g)"/>`,
      `<circle cx="${Math.round(width * 0.72)}" cy="${Math.round(height * 0.34)}" r="150" fill="${color}" opacity="0.55"/>`,
      `<rect x="60" y="60" width="470" height="72" rx="16" fill="#000" opacity="0.45"/>`,
      `<text x="84" y="108" font-family="Helvetica, Arial, sans-serif" font-size="30" fill="#e2e8f0">FIXTURE · 离线测试图</text>`,
      `<text x="60" y="${height - 120}" font-family="Helvetica, Arial, sans-serif" font-size="34" fill="#ffffff">${escapeXml(prompt.slice(0, 42))}</text>`,
      `<text x="60" y="${height - 70}" font-family="Helvetica, Arial, sans-serif" font-size="22" fill="#cbd5e1">no real model call</text>`,
      `</svg>`,
    ].join('');
    const buffer = await sharp(Buffer.from(svg))
      .flatten({ background: '#ffffff' })
      .png()
      .toBuffer();
    const info = await sharp(buffer).metadata();
    return { buffer, mime: 'image/png', width: info.width!, height: info.height! };
  }

  async edit(input: ImageEditInput): Promise<ImageBackendResult> {
    if (this.delayMs > 0) await sleep(this.delayMs);
    const color = pickColor(input.prompt);
    if (input.selection) {
      const { data: rgb, info } = await sharp(input.sourcePng)
        .removeAlpha()
        .toColorspace('srgb')
        .raw()
        .toBuffer({ resolveWithObject: true });
      const { data: mask } = await sharp(input.selection.maskPng)
        .removeAlpha()
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });
      if (info.width !== input.sourceWidth || info.height !== input.sourceHeight) {
        throw new ImageBackendError('MASK_SIZE_MISMATCH', 'fixture: source dimensions changed');
      }
      const cr = parseInt(color.slice(1, 3), 16);
      const cg = parseInt(color.slice(3, 5), 16);
      const cb = parseInt(color.slice(5, 7), 16);
      const out = Buffer.from(rgb);
      for (let i = 0, p = 0; i < mask.length; i++, p += 3) {
        if (mask[i] > 127) {
          out[p] = Math.round(rgb[p] * 0.4 + cr * 0.6);
          out[p + 1] = Math.round(rgb[p + 1] * 0.4 + cg * 0.6);
          out[p + 2] = Math.round(rgb[p + 2] * 0.4 + cb * 0.6);
        }
      }
      const buffer = await sharp(out, { raw: { width: info.width, height: info.height, channels: 3 } })
        .png()
        .toBuffer();
      return { buffer, mime: 'image/png', width: info.width, height: info.height };
    }

    const meta = await sharp(input.sourcePng).metadata();
    const width = meta.width!;
    const height = meta.height!;
    const fontSize = Math.max(16, Math.round(width / 34));
    const overlay = Buffer.from(
      [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`,
        `<rect width="100%" height="100%" fill="${color}" opacity="0.28"/>`,
        `<rect x="0" y="${Math.round(height * 0.78)}" width="100%" height="${Math.round(height * 0.22)}" fill="#000" opacity="0.55"/>`,
        `<text x="${Math.round(width * 0.04)}" y="${Math.round(height * 0.86)}" font-family="Helvetica, Arial, sans-serif" font-size="${fontSize}" fill="#ffffff">FIXTURE EDIT</text>`,
        `<text x="${Math.round(width * 0.04)}" y="${Math.round(height * 0.93)}" font-family="Helvetica, Arial, sans-serif" font-size="${Math.round(fontSize * 0.75)}" fill="#dbeafe">${escapeXml(input.prompt.slice(0, 48))}</text>`,
        `</svg>`,
      ].join(''),
    );
    const buffer = await sharp(input.sourcePng)
      .composite([{ input: overlay }])
      .flatten({ background: '#ffffff' })
      .png()
      .toBuffer();
    return { buffer, mime: 'image/png', width, height };
  }
}

export function createImageBackend(config: AppConfig): ImageBackend {
  return config.image.backend === 'gemini'
    ? new GeminiImageBackend(config)
    : new FixtureImageBackend(config.image.fixtureDelayMs);
}

export function describeBackend(backend: ImageBackend) {
  return { id: backend.id, model: backend.model, selectionMode: backend.selectionMode, configured: backend.configured };
}

export const MAX_EDGE = MAX_IMAGE_EDGE;
