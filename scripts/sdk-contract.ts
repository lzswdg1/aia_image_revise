/**
 * Compile-time contract for the installed @google/genai SDK.
 *
 * This file exists because the field location for the hard-mask reference types
 * differs between Google's APIs:
 *   - Interactions API (GEMINI_TRANSPORT=interactions):
 *       ImageContent.annotations[].{type:"image_metadata", reference_type}
 *   - generateContent (GEMINI_TRANSPORT=generate_content / GEMINI_BASE_URL):
 *       Part.imageMetadata.{referenceType}
 *
 * Both shapes are implemented by src/image-backend.ts and chosen by transport.
 * @tsc must pass for this file (npm run typecheck covers scripts/).
 */
import type { ImageContent, Part } from '@google/genai';

type Expect<T extends true> = T;
type ImageContentHasAnnotations = Expect<'annotations' extends keyof ImageContent ? true : false>;
type PartHasImageMetadata = Expect<'imageMetadata' extends keyof Part ? true : false>;

export const hardMaskBaseImage: ImageContent = {
  type: 'image',
  mime_type: 'image/png',
  data: 'BASE64',
  annotations: [
    { type: 'image_metadata', reference_type: 'base_image' },
  ],
};

export const hardMaskMaskImage: ImageContent = {
  type: 'image',
  mime_type: 'image/png',
  data: 'BASE64',
  annotations: [
    { type: 'image_metadata', reference_type: 'mask' },
  ],
};

// The Interactions ImageContent shape does NOT accept a direct image_metadata
// property. (This is the shape used by generateContent's Part.imageMetadata.)
export const wrongInteractionsShape: ImageContent = {
  type: 'image',
  mime_type: 'image/png',
  data: 'BASE64',
  // @ts-expect-error image_metadata must be wrapped in annotations[].image_metadata
  image_metadata: { reference_type: 'base_image' },
};

// generateContent hard-mask shape, used by GEMINI_TRANSPORT=generate_content.
export const legacyGenerateContentPart: Part = {
  inlineData: { mimeType: 'image/png', data: 'BASE64' },
  imageMetadata: { referenceType: 'BASE_IMAGE' as import('@google/genai').ImageReferenceType },
};

export type SDKContract = [ImageContentHasAnnotations, PartHasImageMetadata];
