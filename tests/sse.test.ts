import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestContext, makeTwoCupsPng } from './helpers.ts';

interface SseFrame {
  event: string;
  data: Record<string, unknown>;
}

function parseFrames(text: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const block of text.split('\n\n')) {
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) continue;
    try {
      frames.push({ event, data: JSON.parse(dataLines.join('\n')) });
    } catch {
      /* heartbeat comments etc. */
    }
  }
  return frames;
}

test('SSE emits real tool.started / tool.finished with turn_id, tool_call_id, duration and result', async () => {
  const ctx = await createTestContext({ FIXTURE_IMAGE_DELAY_MS: '80' });
  const base = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  try {
    const upload = await ctx.app.inject({
      method: 'POST',
      url: '/api/documents',
      payload: { name: 'sse.png', dataBase64: (await makeTwoCupsPng()).toString('base64') },
    });
    const doc = upload.json().document;

    const controller = new AbortController();
    const stream = await fetch(`${base}/api/documents/${doc.id}/events`, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const seen: SseFrame[] = [];

    const turnResponse = await fetch(`${base}/api/documents/${doc.id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '生成一张测试图' }),
    });
    assert.equal(turnResponse.status, 200);

    const deadline = Date.now() + 8000;
    let finished = false;
    while (!finished && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const block = buffer.slice(0, index + 2);
        buffer = buffer.slice(index + 2);
        seen.push(...parseFrames(block));
        index = buffer.indexOf('\n\n');
      }
      finished = seen.some((frame) => frame.event === 'turn.finished');
    }
    controller.abort();
    await reader.cancel().catch(() => undefined);

    const started = seen.filter((f) => f.event === 'tool.started');
    const finishedFrames = seen.filter((f) => f.event === 'tool.finished');
    assert.ok(started.length >= 1, `no tool.started in ${JSON.stringify(seen.map((s) => s.event))}`);
    assert.ok(finishedFrames.length >= 1);
    const start = started[0]!;
    const finish = finishedFrames[0]!;
    assert.equal(start.data.tool_name, 'generate_image');
    assert.equal(finish.data.tool_name, 'generate_image');
    assert.equal(start.data.turn_id, finish.data.turn_id);
    assert.equal(start.data.tool_call_id, finish.data.tool_call_id);
    assert.equal(typeof start.data.turn_id, 'string');
    assert.equal(typeof start.data.tool_call_id, 'string');

    const startTrace = start.data.trace as Record<string, unknown>;
    const finishTrace = finish.data.trace as Record<string, unknown>;
    assert.equal(startTrace.name, 'generate_image');
    assert.equal(startTrace.status, 'running');
    assert.equal(finishTrace.status, 'ok');
    assert.ok(finishTrace.draftId, 'tool.finished should reference the draft');
    assert.equal(typeof finishTrace.durationMs, 'number');
    assert.ok((finishTrace.durationMs as number) >= 70);
    const args = startTrace.args as Record<string, unknown>;
    assert.equal(args.prompt, '生成一张测试图');
    const result = finishTrace.result as Record<string, unknown>;
    assert.equal(result.ok, true);
    assert.equal(result.fixture, true);

    assert.ok(seen.some((f) => f.event === 'turn.started'));
    assert.ok(seen.some((f) => f.event === 'assistant.message'));
    assert.ok(seen.some((f) => f.event === 'turn.finished'));
    assert.ok(seen.some((f) => f.event === 'draft.created'));
  } finally {
    await ctx.app.close();
  }
});
