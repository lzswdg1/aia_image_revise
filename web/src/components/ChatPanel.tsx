import { useEffect, useRef, useState } from 'react';
import type { Health, PublicDocument, PublicTurn, Trace, TraceFocusImage } from '../types';
import { api } from '../api';
import { parseRichText } from '../lib/rich-text';

interface Props {
  doc: PublicDocument;
  health: Health | null;
  onDocument: (doc: PublicDocument) => void;
  onError: (message: string | null) => void;
  onFocusImage: (image: TraceFocusImage) => void;
}

const STATUS_LABEL: Record<Trace['status'], string> = {
  running: '执行中',
  ok: '成功',
  error: '失败',
  stale: '已过期',
};

function traceSummary(trace: Trace): string | null {
  const args = trace.args;
  if (typeof args.prompt === 'string') return args.prompt;
  if (typeof args.question === 'string') return args.question;
  if (typeof args.target === 'string') return args.target;
  if (trace.name === 'switch_version') return '切换画布版本';
  if (trace.name === 'get_canvas_context') return '读取画布上下文';
  return null;
}

function TraceCard({
  trace,
  turn,
  onFocusImage,
}: {
  trace: Trace;
  turn: PublicTurn;
  onFocusImage: (image: TraceFocusImage) => void;
}) {
  const result = (trace.result ?? {}) as Record<string, unknown>;
  const isFixture = result.fixture === true || result.vision_backend === 'fixture';
  const preview = trace.resultPreview ?? trace.staleImageUrl ?? null;
  const errorText = trace.error ?? (typeof result.error === 'string' ? result.error : '');
  const summary = traceSummary(trace);
  const inspectSummary =
    trace.name === 'inspect_image'
      ? `${result.match_count === null || result.match_count === undefined ? 'null' : String(result.match_count)} 个候选${result.uncertain === true ? ' · 不确定' : ''}`
      : null;

  return (
    <div className={`trace-card status-${trace.status}`} data-tool={trace.name}>
      <div className="trace-head">
        <span
          className={`trace-dot status-${trace.status}`}
          title={STATUS_LABEL[trace.status]}
          aria-label={`状态：${STATUS_LABEL[trace.status]}`}
        />
        <span className="trace-name">{trace.name}</span>
        {typeof trace.durationMs === 'number' && (
          <span className="trace-duration mono">{trace.durationMs}ms</span>
        )}
        {trace.hasSelection && <span className="trace-tag">选区</span>}
        {isFixture && <span className="trace-tag fixture-tag">FIXTURE</span>}
      </div>

      <div className="trace-main">
        <div className="trace-text">
          {summary && (
            <div className="trace-summary" title={summary}>
              {summary}
            </div>
          )}
          {inspectSummary && <div className="trace-note">{inspectSummary}</div>}
          {trace.status === 'stale' && (
            <div className="trace-note is-stale">快照已变化，仅保留轨迹</div>
          )}
          {errorText && <div className="trace-error">{errorText}</div>}
        </div>
        {preview && (
          <button
            type="button"
            className="trace-thumb"
            data-action="focus-trace-image"
            title="在主画布查看预览"
            onClick={() => onFocusImage({ url: preview, label: `${trace.name} · 产物` })}
          >
            <img src={preview} alt="产物缩略图" draggable={false} />
          </button>
        )}
      </div>

      <details className="trace-details">
        <summary>详情</summary>
        <dl className="trace-meta-list">
          <div>
            <dt>turn_id</dt>
            <dd className="mono">{turn.id}</dd>
          </div>
          <div>
            <dt>req_id</dt>
            <dd className="mono">{turn.requestId}</dd>
          </div>
          <div>
            <dt>rev</dt>
            <dd className="mono">{turn.rev}</dd>
          </div>
          <div>
            <dt>version_id</dt>
            <dd className="mono">{trace.versionId ?? '—'}</dd>
          </div>
          <div>
            <dt>selection_id</dt>
            <dd className="mono">{trace.selectionId ?? '—'}</dd>
          </div>
          <div>
            <dt>tool_call_id</dt>
            <dd className="mono">{trace.toolCallId}</dd>
          </div>
          {trace.draftId && (
            <div>
              <dt>draft_id</dt>
              <dd className="mono">{trace.draftId}</dd>
            </div>
          )}
        </dl>
        <pre>{JSON.stringify({ args: trace.args, result: trace.result }, null, 2)}</pre>
      </details>
    </div>
  );
}

export function ChatPanel({ doc, health, onDocument, onError, onFocusImage }: Props) {
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const traceCount = doc.turns.reduce((count, turn) => count + turn.traces.length, 0);
  const statusKey = doc.turns
    .map((turn) => `${turn.id}:${turn.status}:${turn.traces.map((trace) => trace.status).join(',')}`)
    .join('|');

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'nearest' });
  }, [doc.turns.length, traceCount, statusKey]);

  async function send(text?: string) {
    const message = (text ?? input).trim();
    if (!message || sending) return;
    setSending(true);
    onError(null);
    try {
      const result = await api.sendMessage(doc.id, message);
      onDocument(result.document);
      setInput('');
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  }

  const running = doc.turns.some((turn) => turn.status === 'running');
  const examples = ['生成一张抽象风景图', '把背景换成浅灰色', '把杯子改红', '切回上一版，再把背景换成浅黄色'];

  return (
    <section className="chat-panel">
      <div className="chat-header">
        <h2>对话</h2>
        {running && (
          <span className="running-indicator">
            <span className="pulse-dot" />
            运行中
          </span>
        )}
      </div>

      <div className="chat-scroll">
        {doc.turns.map((turn) => (
          <article key={turn.id} className="turn">
            <div className="user-bubble">{turn.userText}</div>
            {turn.traces.map((trace) => (
              <TraceCard key={trace.id} trace={trace} turn={turn} onFocusImage={onFocusImage} />
            ))}
            {turn.assistantText && (
              <div className="assistant-bubble">
                {parseRichText(turn.assistantText).map((token, index) =>
                  token.type === 'break' ? (
                    <br key={index} />
                  ) : token.type === 'bold' ? (
                    <strong key={index}>{token.text}</strong>
                  ) : (
                    <span key={index}>{token.text}</span>
                  ),
                )}
              </div>
            )}
            {turn.status === 'running' && (
              <div className="turn-running">
                <span className="pulse-dot" />
                正在执行…
              </div>
            )}
            {turn.status === 'error' && (
              <div className="trace-error">本轮失败：{turn.error ?? '未知错误'}</div>
            )}
          </article>
        ))}
        <div ref={bottomRef} />
      </div>

      <div className="chat-composer-area">
        {doc.turns.length === 0 && (
          <div className="example-row" aria-label="快捷示例">
            {examples.map((example) => (
              <button
                key={example}
                type="button"
                className="example-chip"
                onClick={() => setInput(example)}
              >
                {example}
              </button>
            ))}
          </div>
        )}
        <div className="chat-composer">
          <textarea
            value={input}
            placeholder={health?.llm.configured === false ? '未配置 LLM_API_KEY' : '输入指令…'}
            rows={2}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <button
            type="button"
            className="btn btn-primary btn-compact"
            data-action="send"
            onClick={() => void send()}
            disabled={sending || !input.trim()}
          >
            {sending ? '发送中…' : '发送'}
          </button>
        </div>
        {health && !health.llm.configured && (
          <div className="chat-warning">未配置 LLM_API_KEY</div>
        )}
      </div>
    </section>
  );
}
