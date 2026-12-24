import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTwoCupsPng, uploadDocument, runTurn, createTestContext } from './helpers.ts';
import type { AssistantReply, Orchestrator, InspectOutcome } from '../src/llm.ts';
import { uncertainInspect } from '../src/llm.ts';

interface ScriptedStep {
  content?: string;
  calls?: Array<{ name: string; arguments: Record<string, unknown> | string }>;
}

class ScriptedOrchestrator implements Orchestrator {
  readonly id = 'fixture' as const;
  readonly model = 'scripted-test';
  readonly configured = true;
  readonly fixture = false;
  received: unknown[][] = [];
  private index = 0;
  constructor(private readonly steps: ScriptedStep[]) {}
  async chat(messages: unknown[]): Promise<AssistantReply> {
    this.received.push(structuredClone(messages));
    const step = this.steps[this.index] ?? { content: 'done' };
    this.index++;
    return {
      content: step.content ?? '',
      toolCalls: (step.calls ?? []).map((call, i) => ({
        id: `call_${this.index}_${i}`,
        name: call.name,
        arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
      })),
    };
  }
  async inspect(): Promise<InspectOutcome> {
    return uncertainInspect('scripted test never calls inspect');
  }
}

test('multiple write tool_calls in ONE assistant message execute serially with at most one image write', async () => {
  const llm = new ScriptedOrchestrator([
    {
      calls: [
        { name: 'generate_image', arguments: { prompt: 'first' } },
        { name: 'generate_image', arguments: { prompt: 'second' } },
        { name: 'generate_image', arguments: { prompt: 'third' } },
      ],
    },
    { content: 'done' },
  ]);
  const ctx = await createTestContext({}, { llm });
  try {
    const doc = await uploadDocument(ctx.app, await makeTwoCupsPng());
    const { turn, document } = await runTurn(ctx.app, doc.id, 'batch');

    assert.deepEqual(
      turn.traces.map((t: { name: string }) => t.name),
      ['generate_image', 'generate_image', 'generate_image'],
    );
    assert.equal(turn.traces[0].status, 'ok');
    assert.equal(turn.traces[1].status, 'error');
    assert.equal(turn.traces[2].status, 'error');
    assert.equal(turn.traces[1].result.code, 'WRITE_TOOL_NOT_SERIALIZED');
    assert.equal(turn.traces[2].result.code, 'WRITE_TOOL_NOT_SERIALIZED');
    // Only the first image write produced a draft.
    assert.equal(turn.traces[0].draftId !== undefined, true);
    assert.equal(document.previewDraft?.id, turn.traces[0].draftId);
    const state = ctx.bundle.store.docs.get(doc.id)!;
    assert.equal(
      Object.values(state.drafts).filter((d) => !d.accepted && !d.discarded).length,
      1,
      'only the first write produced a pending draft',
    );

    // Both rejected calls still returned a `role: tool` result to the model.
    const secondRequest = llm.received[1] as Array<{ role: string; content?: string; tool_call_id?: string }>;
    const toolMessages = secondRequest.filter((m) => m.role === 'tool');
    assert.equal(toolMessages.length, 3);
    assert.ok(toolMessages[1]!.content!.includes('WRITE_TOOL_NOT_SERIALIZED'));
    assert.equal(toolMessages[0]!.tool_call_id, 'call_1_0');
    assert.equal(toolMessages[1]!.tool_call_id, 'call_1_1');
    assert.equal(toolMessages[2]!.tool_call_id, 'call_1_2');
  } finally {
    await ctx.app.close();
  }
});

test('read tools in the same batch still run, but a later write in that batch is rejected', async () => {
  const llm = new ScriptedOrchestrator([
    {
      calls: [
        { name: 'get_canvas_context', arguments: {} },
        { name: 'generate_image', arguments: { prompt: 'allowed' } },
        { name: 'edit_image', arguments: { prompt: 'rejected' } },
      ],
    },
    { content: 'done' },
  ]);
  const ctx = await createTestContext({}, { llm });
  try {
    const doc = await uploadDocument(ctx.app, await makeTwoCupsPng());
    const { turn } = await runTurn(ctx.app, doc.id, 'batch-read-write');
    assert.deepEqual(
      turn.traces.map((t: { name: string }) => t.name),
      ['get_canvas_context', 'generate_image', 'edit_image'],
    );
    assert.equal(turn.traces[0].status, 'ok');
    assert.equal(turn.traces[1].status, 'ok');
    assert.equal(turn.traces[2].status, 'error');
    assert.equal(turn.traces[2].result.code, 'WRITE_TOOL_NOT_SERIALIZED');
  } finally {
    await ctx.app.close();
  }
});

test('unknown tools and malformed arguments become tool errors without crashing the turn', async () => {
  const llm = new ScriptedOrchestrator([
    {
      calls: [
        { name: 'no_such_tool', arguments: {} },
        { name: 'generate_image', arguments: '{"prompt": ' },
      ],
    },
    { content: 'handled' },
  ]);
  const ctx = await createTestContext({}, { llm });
  try {
    const doc = await uploadDocument(ctx.app, await makeTwoCupsPng());
    const { turn } = await runTurn(ctx.app, doc.id, 'bad-tools');
    assert.equal(turn.status, 'done');
    assert.equal(turn.assistantText, 'handled');
    assert.equal(turn.traces[0].status, 'error');
    assert.equal(turn.traces[0].result.code, 'UNKNOWN_TOOL');
    assert.equal(turn.traces[1].status, 'error');
    assert.equal(turn.traces[1].result.code, 'INVALID_ARGUMENTS');
  } finally {
    await ctx.app.close();
  }
});

test('max 6 tool steps caps the turn', async () => {
  const steps: ScriptedStep[] = Array.from({ length: 8 }, (_, i) => ({
    calls: [{ name: 'get_canvas_context', arguments: {} }],
  }));
  const llm = new ScriptedOrchestrator(steps);
  const ctx = await createTestContext({}, { llm });
  try {
    const doc = await uploadDocument(ctx.app, await makeTwoCupsPng());
    const { turn } = await runTurn(ctx.app, doc.id, 'loop');
    assert.equal(turn.steps, 6);
    assert.equal(turn.traces.length, 6);
    assert.equal(turn.status, 'done');
  } finally {
    await ctx.app.close();
  }
});
