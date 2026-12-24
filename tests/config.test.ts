import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, publicConfig } from '../src/config.ts';

test('GEMINI transport defaults and gateway baseUrl resolution', () => {
  const plain = loadConfig({});
  assert.equal(plain.image.transport, 'interactions');
  assert.equal(plain.image.baseUrl, '');

  const gateway = loadConfig({ GEMINI_BASE_URL: 'https://aihubmix.com/gemini' });
  assert.equal(gateway.image.transport, 'generate_content');
  assert.equal(gateway.image.baseUrl, 'https://aihubmix.com/gemini');

  const explicitInteractions = loadConfig({
    GEMINI_BASE_URL: 'https://aihubmix.com/gemini',
    GEMINI_TRANSPORT: 'interactions',
  });
  assert.equal(explicitInteractions.image.transport, 'interactions');

  const explicitGateway = loadConfig({ GEMINI_TRANSPORT: 'generate_content' });
  assert.equal(explicitGateway.image.transport, 'generate_content');
  assert.equal(explicitGateway.image.baseUrl, '');

  const geminiBackend = loadConfig({
    IMAGE_BACKEND: 'gemini',
    GEMINI_API_KEY: 'test-key',
    GEMINI_BASE_URL: 'https://aihubmix.com/gemini',
  });
  assert.equal(geminiBackend.image.backend, 'gemini');
  assert.equal(geminiBackend.image.transport, 'generate_content');
  const pub = publicConfig(geminiBackend);
  assert.equal(pub.image.transport, 'generate_content');
  assert.equal(pub.image.baseUrl, 'https://aihubmix.com/gemini');
  assert.equal('apiKey' in pub.image, false);
});
