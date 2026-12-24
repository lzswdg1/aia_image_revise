import type { PublicDocument } from '../types';

interface Props {
  doc: PublicDocument;
  actionBusy: boolean;
  onAcceptDraft: () => void;
  onDiscardDraft: () => void;
}

/**
 * Empty-document stage: there is no uploaded/current version yet, but the
 * right-hand chat can already call generate_image. A valid first draft is shown
 * here with the same action bar; accepting it creates the root version and the
 * regular CanvasEditor takes over.
 */
export function BlankCanvas({ doc, actionBusy, onAcceptDraft, onDiscardDraft }: Props) {
  const draft = doc.previewDraft;
  return (
    <section className="canvas-editor blank-canvas">
      <div className="canvas-top">
        <div className="view-tabs" role="tablist" aria-label="画布视图">
          <button
            type="button"
            role="tab"
            className={`view-tab ${draft ? '' : 'is-active'}`}
            data-view="current"
            aria-selected={!draft}
            disabled
          >
            当前版本
          </button>
          <button
            type="button"
            role="tab"
            className={`view-tab ${draft ? 'is-active' : ''}`}
            data-view="draft"
            aria-selected={Boolean(draft)}
            disabled={!draft}
          >
            待采纳预览
          </button>
          <button type="button" role="tab" className="view-tab" data-view="compare" disabled>
            原图对比
          </button>
        </div>
      </div>

      <div className="stage-area">
        <div className={`stage-viewport ${draft ? 'has-actionbar' : ''}`}>
          {draft ? (
            <div className="blank-draft-image">
              <img src={draft.imageUrl} alt="待采纳预览" draggable={false} />
            </div>
          ) : (
            <div className="empty-center">输入指令生成首张图像</div>
          )}
        </div>

        {draft && (
          <div className="draft-action-bar" role="region" aria-label="待采纳预览操作">
            <span className="draft-prompt" title={draft.prompt}>
              {draft.prompt}
            </span>
            <button
              type="button"
              className="btn btn-primary btn-compact"
              data-action="accept-draft"
              onClick={onAcceptDraft}
              disabled={actionBusy}
            >
              采纳为新版本
            </button>
            <button
              type="button"
              className="btn btn-danger-quiet btn-compact"
              data-action="discard-draft"
              onClick={onDiscardDraft}
              disabled={actionBusy}
            >
              丢弃
            </button>
          </div>
        )}
      </div>

      <div className="canvas-status mono">
        <span>尚无版本</span>
        <span className="status-sep">·</span>
        <span>rev {doc.rev}</span>
        <span className="status-sep">·</span>
        <span className="status-selection">等待生图</span>
      </div>
    </section>
  );
}
