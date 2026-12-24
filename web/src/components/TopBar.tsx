import { useRef, useState } from 'react';
import type { DocumentSummary, Health, PublicDocument } from '../types';

interface Props {
  health: Health | null;
  doc: PublicDocument | null;
  docs: DocumentSummary[];
  busy: boolean;
  uploading: boolean;
  onUploadFile: (file: File | null) => void;
  onSwitchDocument: (id: string) => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleCompare: () => void;
  compareActive: boolean;
  compareAvailable: boolean;
}

/**
 * 44px top bar: document + upload + fixture popover on the left, canvas-level
 * actions centered, one compact runtime status trigger on the right.
 */
export function TopBar({
  health,
  doc,
  docs,
  busy,
  uploading,
  onUploadFile,
  onSwitchDocument,
  onUndo,
  onRedo,
  onToggleCompare,
  compareActive,
  compareAvailable,
}: Props) {
  const [openPopover, setOpenPopover] = useState<'fixture' | 'runtime' | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fixtureMode = Boolean(health && (health.llm.fixture || health.image.fixture));

  return (
    <header className="topbar">
      <div className="topbar-left">
        <span className="product-name">图片 Agent</span>

        <select
          className="doc-picker"
          aria-label="当前文档"
          value={doc?.id ?? ''}
          onChange={(event) => onSwitchDocument(event.target.value)}
          disabled={busy || docs.length === 0}
        >
          {docs.length === 0 && <option value="">未选择文档</option>}
          {docs.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>

        <input
          ref={fileInputRef}
          className="file-input"
          type="file"
          accept="image/*"
          onChange={(event) => {
            onUploadFile(event.target.files?.[0] ?? null);
            event.target.value = '';
          }}
          disabled={uploading}
        />
        <button
          type="button"
          className="btn btn-compact"
          data-action="upload"
          onClick={() => fileInputRef.current?.click()}
          disabled={uploading}
        >
          {uploading ? '上传中…' : '上传图片'}
        </button>

        {fixtureMode && (
          <div className={`pop-anchor ${openPopover === 'fixture' ? 'is-open' : ''}`}>
            <button
              type="button"
              className="fixture-badge"
              data-action="fixture-badge"
              aria-expanded={openPopover === 'fixture'}
              onClick={() => setOpenPopover(openPopover === 'fixture' ? null : 'fixture')}
            >
              FIXTURE 模式
            </button>
            <div className="popover fixture-popover" role="dialog" aria-label="FIXTURE 模式说明">
              <strong>FIXTURE 模式</strong>
              <p>
                当前使用离线测试夹具，不是真实模型输出。在 <code>.env</code> 中设置{' '}
                <code>LLM_API_KEY</code>、<code>GEMINI_API_KEY</code>，并移除{' '}
                <code>LLM_PROVIDER=fixture</code>、<code>IMAGE_BACKEND=fixture</code> 后重启。
              </p>
            </div>
          </div>
        )}
      </div>

      <div className="topbar-center" role="group" aria-label="画布操作">
        <button
          type="button"
          className="btn btn-compact"
          data-action="undo"
          onClick={onUndo}
          disabled={busy || !doc?.canUndo}
        >
          撤销
        </button>
        <button
          type="button"
          className="btn btn-compact"
          data-action="redo"
          onClick={onRedo}
          disabled={busy || !doc?.canRedo}
        >
          重做
        </button>
        <button
          type="button"
          className={`btn btn-compact ${compareActive ? 'is-active' : ''}`}
          data-action="toggle-compare"
          aria-pressed={compareActive}
          onClick={onToggleCompare}
          disabled={!compareAvailable}
        >
          原图对比
        </button>
        {doc && doc.versions.length > 0 ? (
          <a
            className="btn btn-compact"
            data-action="export"
            href={`/api/documents/${doc.id}/export`}
            download
          >
            导出 PNG
          </a>
        ) : (
          <button type="button" className="btn btn-compact" disabled>
            导出 PNG
          </button>
        )}
      </div>

      <div className="topbar-right">
        {health && (
          <div className={`pop-anchor ${openPopover === 'runtime' ? 'is-open' : ''}`}>
            <button
              type="button"
              className="runtime-trigger"
              data-action="runtime-status"
              aria-expanded={openPopover === 'runtime'}
              onClick={() => setOpenPopover(openPopover === 'runtime' ? null : 'runtime')}
            >
              <span className={`runtime-dot ${fixtureMode ? 'is-fixture' : ''}`} />
              <span>
                {health.llm.provider} / {health.image.backend}
              </span>
            </button>
            <div className="popover runtime-popover" role="dialog" aria-label="运行状态">
              <strong>运行状态</strong>
              <dl className="runtime-list">
                <div>
                  <dt>编排</dt>
                  <dd>
                    {health.llm.provider} · {health.llm.model}
                    {health.llm.configured ? '' : ' · 未配置 Key'}
                  </dd>
                </div>
                <div>
                  <dt>图像后端</dt>
                  <dd>
                    {health.image.backend} · {health.image.model}
                  </dd>
                </div>
                <div>
                  <dt>选区模式</dt>
                  <dd>{health.image.selectionMode}</dd>
                </div>
              </dl>
            </div>
          </div>
        )}
      </div>
    </header>
  );
}
