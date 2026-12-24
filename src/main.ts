import { loadDotEnv } from './env-file.ts';

loadDotEnv();

import { buildServer } from './server.ts';

const bundle = await buildServer();
const { app, config } = bundle;
const address = await app.listen({ port: config.port, host: config.host });
const health = await app.inject({ method: 'GET', url: '/api/health' });
try {
  const data = health.json() as { llm: { provider: string; configured: boolean }; image: { backend: string; configured: boolean } };
  console.log(`[gemini-image-agent] listening on ${address}`);
  console.log(`[gemini-image-agent] orchestrator=${data.llm.provider} configured=${data.llm.configured} · image backend=${data.image.backend} configured=${data.image.configured}`);
  if (data.llm.provider === 'fixture' || data.image.backend === 'fixture') {
    console.log('[gemini-image-agent] FIXTURE MODE: results are clearly-labelled offline test fixtures, not real model calls.');
  }
} catch {
  console.log(`[gemini-image-agent] listening on ${address}`);
}
