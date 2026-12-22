import { MOVE_RELATION_LABELS } from '../core/move-intent.mjs';
import { describeTargetShort } from '../core/snapshot.mjs';
import { STYLE_PROP_LABELS } from '../core/style-tweak.mjs';
import { formatCandidateShort, kindLabel } from '../core/utils.mjs';
import { h, svgIcon } from '../styles/overlay.css.mjs';
import { createAttachmentThumbNode } from './composer.mjs';

function buildTweakDiffNode(ann, onRestoreHidden) {
  const rows = [];
  const isHidden = Array.isArray(ann.styleTweaks) && ann.styleTweaks.some((t) => t.property === 'display' && t.value === 'none');

  if (ann.target && ann.target.kind === 'move') {
    const rel = MOVE_RELATION_LABELS[ann.target.relation] || ann.target.relation;
    rows.push(h('div', { className: 'wf-diff-row' }, [
      h('span', { className: 'wf-diff-prop' }, '移动意图'),
      h('span', null, describeTargetShort(ann.target.source)),
      h('span', null, '→'),
      h('span', { className: 'wf-diff-val' }, `${describeTargetShort(ann.target.destination)}（${rel}）`),
    ]));
  }

  if (Array.isArray(ann.styleTweaks)) {
    for (const tw of ann.styleTweaks) {
      const label = STYLE_PROP_LABELS[tw.property] || tw.property;
      const isColor = tw.property === 'color' || tw.property === 'backgroundColor';
      rows.push(h('div', { className: 'wf-diff-row' }, [
        h('span', { className: 'wf-diff-prop' }, label),
        h('span', { className: 'wf-diff-orig' }, [
          isColor && tw.original !== 'transparent' ? h('i', { className: 'wf-color-swatch', style: { background: tw.original } }) : null,
          tw.property === 'display' ? '显示' : tw.original,
        ]),
        h('span', null, '→'),
        h('span', { className: 'wf-diff-val' }, [
          isColor && tw.value !== 'transparent' ? h('i', { className: 'wf-color-swatch', style: { background: tw.value } }) : null,
          tw.property === 'display' && tw.value === 'none' ? '隐藏' : tw.value,
        ]),
      ]));
    }
  }

  if (ann.textOverride) {
    rows.push(h('div', { className: 'wf-diff-row' }, [
      h('span', { className: 'wf-diff-prop' }, '文案改字'),
      h('span', { className: 'wf-diff-orig' }, `「${ann.textOverride.original}」`),
      h('span', null, '→'),
      h('span', { className: 'wf-diff-val' }, `「${ann.textOverride.value}」`),
    ]));
  }

  if (rows.length === 0) return null;

  const box = h('div', { className: 'wf-diff-list' }, rows);
  if (isHidden && onRestoreHidden) {
    box.appendChild(h('div', { style: { marginTop: '3px' } }, h('button', {
      type: 'button',
      className: 'wf-mini-btn',
      dataset: { wfRestoreAnn: ann.id },
      onClick: () => onRestoreHidden(ann.id),
    }, [svgIcon('undo', 11), '恢复显示'])));
  }
  return box;
}

export function buildNotesListNode({ state, isMulti, candidates, onJumpOrEdit, onDelete, onRestoreHidden }) {
  const wrap = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } });
  if (state.annotations.length === 0) {
    wrap.appendChild(h('div', { className: 'wf-empty' }, '暂无批注'));
    return wrap;
  }
  state.annotations.forEach((ann, idx) => {
    const isOther = isMulti && ann.candidateId && ann.candidateId !== state.activeCandidateId;
    const hasTweaks = (Array.isArray(ann.styleTweaks) && ann.styleTweaks.length > 0) || Boolean(ann.textOverride);
    const pillLabel = ann.target.kind === 'move'
      ? '移动位置'
      : (hasTweaks ? '样式/改字' : kindLabel(ann.target.kind));

    const card = h('article', { className: `wf-note-item${isOther ? ' is-other-cand' : ''}` }, [
      h('div', { className: 'wf-note-top' }, [
        h('div', { className: 'wf-note-meta' }, [
          h('span', { className: 'wf-note-num tabular' }, String(idx + 1)),
          isMulti && ann.candidateId ? h('span', { className: 'wf-cand-tag' }, formatCandidateShort(ann.candidateId, candidates)) : null,
          h('span', { className: 'wf-kind-pill' }, pillLabel),
          ann.target.precision === 'region-fallback' ? h('span', { className: 'wf-fallback-pill' }, '区域降级') : null,
        ]),
        h('div', { className: 'wf-note-actions' }, [
          ann.target.kind !== 'page' ? h('button', {
            type: 'button',
            className: 'wf-icon-btn',
            title: '定位到目标',
            'aria-label': '定位到目标',
            onClick: () => onJumpOrEdit(ann, false),
          }, svgIcon('pin', 13)) : null,
          h('button', {
            type: 'button',
            className: 'wf-icon-btn',
            title: '编辑批注',
            'aria-label': '编辑批注',
            disabled: state.submitting,
            onClick: () => onJumpOrEdit(ann, true),
          }, svgIcon('edit', 13)),
          h('button', {
            type: 'button',
            className: 'wf-icon-btn is-danger',
            title: '删除批注',
            'aria-label': '删除批注',
            disabled: state.submitting,
            onClick: () => onDelete(ann.id),
          }, svgIcon('trash', 13)),
        ]),
      ]),
      h('div', { className: 'wf-note-target-line', title: `${ann.pagePath} · ${describeTargetShort(ann.target)}` },
        `${describeTargetShort(ann.target)} · ${ann.pagePath}`),
      ann.target.kind === 'text' && ann.target.quote
        ? h('div', { className: 'wf-quote-box', style: { marginBottom: '0' } }, `「${ann.target.quote}」`)
        : null,
      buildTweakDiffNode(ann, onRestoreHidden),
      ann.comment ? h('p', { className: 'wf-note-body' }, ann.comment) : null,
      ann.attachments && ann.attachments.length > 0
        ? h('div', { className: 'wf-thumbs', style: { marginTop: '2px' } }, ann.attachments.map((att) =>
            h('div', { className: `wf-thumb-item${att.missing ? ' is-missing' : ''}`, style: { width: '84px' } }, [
              createAttachmentThumbNode(att, 42),
              h('div', { className: 'wf-thumb-name', title: att.filename }, att.filename),
            ]),
          ))
        : null,
    ]);
    wrap.appendChild(card);
  });
  return wrap;
}

export function renderQuickList({
  listRoot,
  state,
  isMulti,
  candidates,
  hasAnyStylePreview,
  onToggleCompareOriginal,
  onRestoreHidden,
  onClearAll,
  onResetDockPos,
  onClose,
  onJumpOrEdit,
  onDelete,
}) {
  listRoot.textContent = '';
  if (!state.visible || !state.listOpen) return;

  const pop = h('section', {
    className: 'wf-card wf-list-popover',
    role: 'dialog',
    'aria-label': '批注轻清单',
  }, [
    h('div', { className: 'wf-pop-head' }, [
      h('h3', { className: 'wf-pop-title' }, `批注（${state.annotations.length}）`),
      h('div', { className: 'wf-row-gap' }, [
        (hasAnyStylePreview || state.compareOriginalMode) && onToggleCompareOriginal ? h('button', {
          type: 'button',
          className: 'wf-mini-btn',
          dataset: { wfCompareOrig: '1' },
          'aria-pressed': String(Boolean(state.compareOriginalMode)),
          onClick: () => onToggleCompareOriginal({ fromSummary: false }),
        }, [svgIcon('eye', 11), state.compareOriginalMode ? '恢复预览' : '对比原貌']) : null,
        state.annotations.length > 0 ? h('button', {
          type: 'button', className: 'wf-mini-btn', disabled: state.submitting, onClick: onClearAll,
        }, '清空') : null,
        state.dockPos ? h('button', {
          type: 'button', className: 'wf-mini-btn', onClick: onResetDockPos,
        }, '胶囊居中') : null,
        h('button', {
          type: 'button', className: 'wf-icon-btn', 'aria-label': '关闭轻清单', onClick: onClose,
        }, svgIcon('close', 14)),
      ]),
    ]),
    h('div', { className: 'wf-pop-body' }, buildNotesListNode({
      state,
      isMulti,
      candidates,
      onJumpOrEdit,
      onDelete,
      onRestoreHidden,
    })),
  ]);
  listRoot.appendChild(pop);
}
