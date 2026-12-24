import type { PublicDocument } from '../types';

interface Props {
  doc: PublicDocument;
  busy: boolean;
  onSwitch: (versionId: string) => void;
}

const KIND_LABEL: Record<string, string> = {
  upload: '上传',
  generated: '生成',
  edited: '改图',
  region_edit: '区域编辑',
  erased: '擦除',
};

export function shortVersionId(id: string): string {
  return `v_${id.replace(/^v_/, '').slice(-5)}`;
}

/** Left sidebar: compact branch selector over a thumbnail version list. */
export function VersionList({ doc, busy, onSwitch }: Props) {
  return (
    <section className="version-panel">
      <div className="version-panel-head">
        <h2>版本历史</h2>
        <span className="version-count">{doc.versions.length}</span>
      </div>

      <select
        className="branch-select"
        aria-label="分支选择"
        value={doc.currentVersionId ?? ''}
        disabled={busy || doc.versions.length === 0}
        onChange={(event) => onSwitch(event.target.value)}
      >
        {doc.versions.length === 0 && (
          <option value="" disabled>
            还没有版本
          </option>
        )}
        {doc.versions.map((v) => (
          <option key={v.id} value={v.id}>
            {'· '.repeat(v.depth)}
            {v.label} · {shortVersionId(v.id)}
          </option>
        ))}
      </select>

      <ol className="version-list">
        {doc.versions.map((v) => {
          const isCurrent = v.id === doc.currentVersionId;
          return (
            <li key={v.id} className={isCurrent ? 'current' : ''}>
              <button
                type="button"
                className="version-row"
                onClick={() => {
                  if (!isCurrent) onSwitch(v.id);
                }}
                disabled={busy}
                aria-current={isCurrent ? 'true' : undefined}
                title={v.prompt || v.label}
              >
                <img className="version-thumb" src={v.imageUrl} alt="" draggable={false} />
                <span className="version-text">
                  <span className="version-name">{v.label}</span>
                  <span className="version-meta">
                    <span className="mono">{shortVersionId(v.id)}</span>
                    <span>{KIND_LABEL[v.kind] ?? v.kind}</span>
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
