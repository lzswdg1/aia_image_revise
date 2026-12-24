import path from 'node:path';

export type LlmProvider = 'deepseek' | 'openai-compatible' | 'fixture';
export type ImageBackendId = 'gemini' | 'fixture';
export type ImageTransport = 'interactions' | 'generate_content';

export interface AppConfig {
  host: string;
  port: number;
  dataDir: string;
  llm: {
    provider: LlmProvider;
    baseURL: string;
    apiKey: string;
    model: string;
  };
  image: {
    backend: ImageBackendId;
    apiKey: string;
    model: string;
    fixtureDelayMs: number;
    /** Optional gateway base URL (e.g. https://aihubmix.com/gemini). Empty → Google default. */
    baseUrl: string;
    /** interactions (Google Interactions API) or generate_content (AIHubMix native passthrough). */
    transport: ImageTransport;
  };
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const llmProviderRaw = (env.LLM_PROVIDER || 'deepseek').trim();
  const llmProvider: LlmProvider =
    llmProviderRaw === 'fixture' || llmProviderRaw === 'openai-compatible'
      ? llmProviderRaw
      : 'deepseek';
  const backendRaw = (env.IMAGE_BACKEND || '').trim();
  const backend: ImageBackendId =
    backendRaw === 'gemini' || backendRaw === 'fixture'
      ? backendRaw
      : env.GEMINI_API_KEY
        ? 'gemini'
        : 'fixture';
  const geminiBaseUrl = (env.GEMINI_BASE_URL || '').trim();
  const transportRaw = (env.GEMINI_TRANSPORT || '').trim();
  const transport: ImageTransport =
    transportRaw === 'generate_content' || transportRaw === 'interactions'
      ? transportRaw
      : geminiBaseUrl
        ? 'generate_content'
        : 'interactions';
  const dataDir = path.resolve(env.DATA_DIR || './data');
  return {
    host: env.HOST || '127.0.0.1',
    port: num(env.PORT, 3000),
    dataDir,
    llm: {
      provider: llmProvider,
      baseURL: env.LLM_BASE_URL || 'https://api.deepseek.com',
      apiKey: env.LLM_API_KEY || '',
      model: env.LLM_MODEL || 'deepseek-flash',
    },
    image: {
      backend,
      apiKey: env.GEMINI_API_KEY || '',
      model: env.IMAGE_MODEL || 'gemini-nano-banana-3',
      fixtureDelayMs: num(env.FIXTURE_IMAGE_DELAY_MS, 0),
      baseUrl: geminiBaseUrl,
      transport,
    },
  };
}

export function publicConfig(config: AppConfig) {
  const llmConfigured =
    config.llm.provider === 'fixture' ? true : Boolean(config.llm.apiKey);
  const imageConfigured =
    config.image.backend === 'fixture' ? true : Boolean(config.image.apiKey);
  return {
    llm: {
      provider: config.llm.provider,
      model: config.llm.provider === 'fixture' ? 'fixture-orchestrator' : config.llm.model,
      baseURL: config.llm.provider === 'fixture' ? null : config.llm.baseURL,
      configured: llmConfigured,
      fixture: config.llm.provider === 'fixture',
    },
    image: {
      backend: config.image.backend,
      model: config.image.backend === 'fixture' ? 'fixture-image-backend' : config.image.model,
      configured: imageConfigured,
      fixture: config.image.backend === 'fixture',
      baseUrl: config.image.baseUrl || null,
      transport: config.image.transport,
    },
    fixture: config.llm.provider === 'fixture' || config.image.backend === 'fixture',
  };
}
