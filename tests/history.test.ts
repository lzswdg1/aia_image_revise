import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestContext, makeTwoCupsPng, runTurn, uploadDocument } from './helpers.ts';
import type { AssistantReply, InspectOutcome, Orchestrator } from '../src/llm.ts';
import { uncertainInspect } from '../src/llm.ts';

interface ScriptStep {
  content?: string;
  calls?: Array<{ name: string; arguments: Record<string, unknown> }>;
}

class HistoryProbeOrchestrator implements Orchestrator {
  readonly id = 'fixture' as const;
  readonly model = 'history-probe';
  readonly configured = true;
  readonly fixture = false;
  readonly calls: Array<Array<{ role: string; content?: string | null }>> = [];
  private queue: ScriptStep[];
  private index = 0;

  constructor(steps: ScriptStep[]) {
    this.queue = steps;
  }

  async chat(messages: unknown[]): Promise<AssistantReply> {
    this.calls.push(structuredClone(messages) as Array<{ role: string; content?: string | null }>);
    const step = this.queue[this.index++] ?? { content: 'done' };
    return {
      content: step.content ?? '',
      toolCalls: (step.calls ?? []).map((call, i) => ({
        id: `history_call_${this.index}_${i}`,
        name: call.name,
        arguments: JSON.stringify(call.arguments),
      })),
    };
  }

  async inspect(): Promise<InspectOutcome> {
    return uncertainInspect('history test does not call inspect');
  }
}

test('multi-turn history: previous user text + assistant text + compact tool summary reach the next DeepSeek call, without base64/tool JSON', async () => {
  const hugeBase64 = 'A'.repeat(4000);
  const llm = new HistoryProbeOrchestrator([
    { calls: [{ name: 'generate_image', arguments: { prompt: 'a calm lake at dusk' } }] },
    {
      content: `第一轮完成：**已生成预览**。\n冗余 data:image/png;base64,${hugeBase64}\n后续说明。`,
    },
    { content: '第二轮完成：已理解指代。' },
  ]);
  const ctx = await createTestContext({}, { llm });
  try {
    const doc = await uploadDocument(ctx.app, await makeTwoCupsPng());
    await runTurn(ctx.app, doc.id, '把桌面调成蓝色，并生成一张湖景图');
    await runTurn(ctx.app, doc.id, '把刚才那个再调深一点');

    assert.equal(llm.calls.length, 3);
    const messages = llm.calls[2]!;
    assert.deepEqual(
      messages.slice(0, 4).map((message) => message.role),
      ['system', 'user', 'assistant', 'user'],
    );
    assert.match(messages[1]!.content ?? '', /把桌面调成蓝色，并生成一张湖景图/);
    const historyAssistant = messages[2]!.content ?? '';
    assert.match(historyAssistant, /第一轮完成/);
    assert.match(historyAssistant, /已生成预览/);
    assert.match(historyAssistant, /\[工具执行摘要\]/);
    assert.match(historyAssistant, /generate_image:ok/);
    assert.match(historyAssistant, /draft_id=/);
    assert.ok(!historyAssistant.includes('data:image'));
    assert.ok(!historyAssistant.includes(hugeBase64.slice(0, 200)));
    assert.ok(historyAssistant.length < 1500, `history should be compact, got ${historyAssistant.length} chars`);
    assert.match(messages[3]!.content ?? '', /把刚才那个再调深一点/);
    assert.match(messages[3]!.content ?? '', /\[画布上下文\]/);
    // Raw tool messages are not replayed; only the compact summary is.
    assert.equal(messages.some((message) => message.role === 'tool'), false);
    // No raw tool args/result JSON from the previous turn leaks into history.
    assert.equal(messages.some((message) => (message.content ?? '').includes('"prompt":"a calm lake at dusk"')), false);
  } finally {
    await ctx.app.close();
  }
});
