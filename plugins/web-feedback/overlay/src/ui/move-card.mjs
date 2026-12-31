import { isImeEvent } from '../core/dom.mjs';
import { buildMoveTarget, MOVE_RELATION_LABELS } from '../core/move-intent.mjs';
import { describeTargetShort } from '../core/snapshot.mjs';
import { h, svgIcon } from '../styles/overlay.css.mjs';
import { createAttachmentThumbNode } from './composer.mjs';

function attachmentIdsSig(list) {
  return (list || []).map((a) => `${a.clientId}:${a.missing ? 1 : 0}`).join('|');
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function computeCardPosition(cardRect, destRect, sourceRect, anchorPoint) {
  const w = cardRect.width;
  const hVal = cardRect.height;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 12;
  const bottomLimit = Math.max(margin + hVal, vh - 74);

  const primary = destRect || sourceRect;
  if (!primary) {
    const pt = anchorPoint || { x: vw / 2, y: Math.min(220, vh * 0.3) };
    return {
      left: Math.round(clamp(pt.x - w / 2, margin, Math.max(margin, vw - w - margin))),
      top: Math.round(clamp(pt.y + 8, margin, Math.max(margin, bottomLimit - hVal))),
    };
  }

  const slots = [
    [primary.left, primary.bottom + 14],
    [primary.left - w - 16, primary.top],
    [primary.right + 16, primary.top],
    [primary.left, primary.top - hVal - 14],
    [margin, margin],
    [vw - w - margin, bottomLimit - hVal],
  ];

  const overlapArea = (x, y, q) => {
    if (!q) return 0;
    const ox = Math.max(0, Math.min(x + w, q.right + 8) - Math.max(x, q.left - 8));
    const oy = Math.max(0, Math.min(y + hVal, q.bottom + 8) - Math.max(y, q.top - 8));
    return ox * oy;
  };

  let best = null;
  for (const [rawX, rawY] of slots) {
    const x = clamp(rawX, margin, Math.max(margin, vw - w - margin));
    const y = clamp(rawY, margin, Math.max(margin, bottomLimit - hVal));
    const score = (2 * overlapArea(x, y, primary)) + overlapArea(x, y, sourceRect);
    if (!best || score < best.score) {
      best = { left: Math.round(x), top: Math.round(y), score };
    }
  }
  return { left: best.left, top: best.top };
}

function snapshotToRect(snap, liveEl) {
  if (liveEl && liveEl.isConnected && typeof liveEl.getBoundingClientRect === 'function') {
    const r = liveEl.getBoundingClientRect();
    if (r.width > 0 || r.height > 0) return r;
  }
  if (snap && snap.rect && (snap.rect.w > 0 || snap.rect.h > 0)) {
    const sx = (snap.scroll && Number.isFinite(snap.scroll.x)) ? snap.scroll.x - window.scrollX : 0;
    const sy = (snap.scroll && Number.isFinite(snap.scroll.y)) ? snap.scroll.y - window.scrollY : 0;
    const left = snap.rect.x + sx;
    const top = snap.rect.y + sy;
    return {
      left,
      top,
      right: left + snap.rect.w,
      bottom: top + snap.rect.h,
      width: snap.rect.w,
      height: snap.rect.h,
    };
  }
  return null;
}

export function createMoveCardController(ctx) {
  const {
    shadow,
    dragShieldEl,
    onSave,
    onDelete,
    onOpen,
    onClose,
    onDirtyChange,
    onVisualChange,
  } = ctx;

  const root = h('div');
  shadow.appendChild(root);

  let card = null;
  let inlineError = null;
  let lastReportedDirty = false;
  let activeDragCleanup = null;
  let focusRaf = 0;

  function cancelPendingFocus() {
    if (focusRaf) {
      cancelAnimationFrame(focusRaf);
      focusRaf = 0;
    }
  }

  function cleanupDrag() {
    if (activeDragCleanup) {
      activeDragCleanup();
      activeDragCleanup = null;
    }
  }

  function getCard() {
    return card;
  }

  function isDirty() {
    if (!card) return false;
    if (card.editId) {
      return (
        card.comment !== card.initialComment
        || card.relation !== card.initialRelation
        || attachmentIdsSig(card.attachments) !== card.initialAttSig
      );
    }
    return true;
  }

  function notifyDirty() {
    const dirty = isDirty();
    if (dirty !== lastReportedDirty) {
      lastReportedDirty = dirty;
      if (onDirtyChange) onDirtyChange(dirty, Boolean(card));
    } else if (!card && onDirtyChange) {
      onDirtyChange(false, false);
    }
  }

  function open(opts) {
    if (onOpen) onOpen();
    cancelPendingFocus();
    cleanupDrag();
    inlineError = null;
    const isArea = opts.destSnapshot && opts.destSnapshot.kind === 'area';
    const initialRelation = isArea
      ? 'to-area'
      : (['before', 'after', 'inside'].includes(opts.relation) ? opts.relation : 'before');
    const initialComment = typeof opts.comment === 'string' ? opts.comment : '';
    const initialAttachments = Array.isArray(opts.attachments) ? opts.attachments.map((a) => ({ ...a })) : [];
    card = {
      editId: opts.editId || null,
      candidateId: opts.candidateId || null,
      sourceSnapshot: opts.sourceSnapshot,
      sourceEl: opts.sourceEl || null,
      destSnapshot: opts.destSnapshot,
      destEl: opts.destEl || null,
      isArea,
      relation: initialRelation,
      comment: initialComment,
      attachments: initialAttachments,
      initialRelation,
      initialComment,
      initialAttSig: attachmentIdsSig(initialAttachments),
      anchorPoint: opts.anchorPoint || null,
      pos: null,
    };
    render();
    notifyDirty();
    if (onVisualChange) onVisualChange();
    if (opts.autoFocus !== false) {
      const openedCard = card;
      focusRaf = requestAnimationFrame(() => {
        focusRaf = 0;
        if (card !== openedCard) return;
        const inp = root.querySelector('[data-wf-move-comment="1"]');
        if (inp) inp.focus({ preventScroll: true });
      });
    }
  }

  function focusInput() {
    const inp = root.querySelector('[data-wf-move-comment="1"]');
    if (inp) inp.focus({ preventScroll: true });
  }

  function close() {
    cancelPendingFocus();
    cleanupDrag();
    if (!card) return;
    card = null;
    inlineError = null;
    root.textContent = '';
    lastReportedDirty = false;
    if (onDirtyChange) onDirtyChange(false, false);
    if (onVisualChange) onVisualChange();
    if (onClose) onClose();
  }

  function submit() {
    if (!card) return;
    const missingAtts = (card.attachments || []).filter((a) => a.missing);
    if (missingAtts.length > 0) {
      inlineError = '存在刷新后丢失的图片占位，请先移除后再保存';
      render();
      return;
    }
    const validAtts = (card.attachments || [])
      .filter((a) => !a.missing && a.dataBase64)
      .map((a) => ({
        clientId: a.clientId,
        filename: a.filename,
        mime: a.mime,
        bytes: a.bytes,
        dataBase64: a.dataBase64,
      }));
    const target = buildMoveTarget({
      sourceSnapshot: card.sourceSnapshot,
      destSnapshot: card.destSnapshot,
      relation: card.relation,
    });
    const payload = {
      editId: card.editId,
      candidateId: card.candidateId,
      target,
      sourceEl: card.sourceEl,
      destEl: card.destEl,
      comment: card.comment.trim(),
      attachments: validAtts,
    };
    cancelPendingFocus();
    cleanupDrag();
    card = null;
    inlineError = null;
    root.textContent = '';
    lastReportedDirty = false;
    if (onDirtyChange) onDirtyChange(false, false);
    if (onVisualChange) onVisualChange();
    onSave(payload);
  }

  function attachHeaderDrag(headEl, popEl) {
    headEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return;
      e.preventDefault();
      e.stopPropagation();
      cleanupDrag();

      const rect = popEl.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const origLeft = rect.left;
      const origTop = rect.top;
      const pointerId = e.pointerId;
      let cleaned = false;

      if (dragShieldEl) dragShieldEl.hidden = false;
      try {
        if (typeof headEl.setPointerCapture === 'function' && Number.isFinite(pointerId)) {
          headEl.setPointerCapture(pointerId);
        }
      } catch {
        // Ignore
      }

      const onMove = (ev) => {
        if (Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) return;
        const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
        const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
        const left = clamp(origLeft + (ev.clientX - startX), 8, maxLeft);
        const top = clamp(origTop + (ev.clientY - startY), 8, maxTop);
        if (card) card.pos = { left: Math.round(left), top: Math.round(top) };
        popEl.style.left = `${Math.round(left)}px`;
        popEl.style.top = `${Math.round(top)}px`;
      };

      const onEnd = (ev) => {
        if (ev && ev.type !== 'blur' && Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) {
          return;
        }
        cleanup();
      };

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (dragShieldEl) dragShieldEl.hidden = true;
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onEnd, true);
        window.removeEventListener('pointercancel', onEnd, true);
        window.removeEventListener('blur', onEnd);
        try {
          if (typeof headEl.releasePointerCapture === 'function' && Number.isFinite(pointerId)) {
            if (typeof headEl.hasPointerCapture !== 'function' || headEl.hasPointerCapture(pointerId)) {
              headEl.releasePointerCapture(pointerId);
            }
          }
        } catch {
          // Ignore
        }
        if (activeDragCleanup === cleanup) activeDragCleanup = null;
      };

      activeDragCleanup = cleanup;
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onEnd, true);
      window.addEventListener('pointercancel', onEnd, true);
      window.addEventListener('blur', onEnd);
    });
  }

  function render() {
    cleanupDrag();
    root.textContent = '';
    if (!card) return;

    const headEl = h('div', {
      className: 'wf-comp-head is-draggable',
      dataset: { wfMoveCardDrag: '1' },
      title: '拖动移位',
    }, [
      h('div', { className: 'wf-comp-target' }, [
        h('span', { className: 'wf-comp-grip', 'aria-hidden': 'true' }, svgIcon('grip', 13)),
        h('span', { className: 'wf-kind-pill' }, '移动位置'),
        h('span', { className: 'wf-selector-text' }, '零改写页面结构，仅记录移动意图'),
      ]),
      h('button', {
        type: 'button',
        className: 'wf-icon-btn',
        'aria-label': '关闭移动确认卡',
        onClick: close,
      }, svgIcon('close', 14)),
    ]);

    const relOptions = card.isArea
      ? ['to-area']
      : ['before', 'after', 'inside'];

    const relSeg = h('div', {
      className: 'wf-move-rels',
      role: 'group',
      'aria-label': '目标位置关系',
    }, relOptions.map((rel) => h('button', {
      type: 'button',
      className: 'wf-move-rel-btn',
      dataset: { wfMoveRel: rel },
      'aria-pressed': String(card.relation === rel),
      onClick: () => {
        card.relation = rel;
        render();
        notifyDirty();
        if (onVisualChange) onVisualChange();
      },
    }, MOVE_RELATION_LABELS[rel])));

    const routeRow = h('div', { className: 'wf-move-route' }, [
      h('span', { className: 'wf-move-chip', title: describeTargetShort(card.sourceSnapshot) }, describeTargetShort(card.sourceSnapshot)),
      h('span', { className: 'wf-move-arrow', 'aria-hidden': 'true' }, svgIcon('arrowRight', 13)),
      h('span', { className: 'wf-move-chip', title: describeTargetShort(card.destSnapshot) }, describeTargetShort(card.destSnapshot)),
    ]);

    const commentInput = h('input', {
      type: 'text',
      className: 'wf-input',
      dataset: { wfMoveComment: '1' },
      placeholder: '补充移动原因（可选，可留空直接保存）...',
      value: card.comment,
      onInput: (e) => {
        card.comment = e.target.value;
        notifyDirty();
      },
      onKeydown: (e) => {
        if (isImeEvent(e)) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          submit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      },
    });

    const pop = h('section', {
      className: 'wf-card wf-move-card',
      role: 'dialog',
      'aria-label': card.editId ? '编辑移动意图' : '确认移动意图',
      dataset: { wfMoveCard: '1' },
      onPointerdown: (e) => e.stopPropagation(),
      onMousedown: (e) => e.stopPropagation(),
      onClick: (e) => e.stopPropagation(),
    }, [
      headEl,
      relSeg,
      routeRow,
      h('div', { style: { display: 'flex', marginBottom: '8px' } }, commentInput),
      inlineError ? h('div', { className: 'wf-inline-error', role: 'alert' }, inlineError) : null,
      card.attachments && card.attachments.length > 0 ? h('div', { className: 'wf-thumbs', style: { marginBottom: '8px' } }, card.attachments.map((att, idx) =>
        h('div', { className: `wf-thumb-item${att.missing ? ' is-missing' : ''}` }, [
          createAttachmentThumbNode(att, 42),
          h('div', { className: 'wf-thumb-name', title: att.filename }, att.filename),
          h('button', {
            type: 'button',
            className: 'wf-thumb-del',
            'aria-label': `移除 ${att.filename}`,
            onClick: () => {
              card.attachments.splice(idx, 1);
              inlineError = null;
              render();
              notifyDirty();
            },
          }, '×'),
        ]),
      )) : null,
      h('div', { className: 'wf-comp-foot' }, [
        h('span', { style: { fontSize: '11px', color: '#71717a' } }, 'Enter 保存 · Esc 取消'),
        h('div', { className: 'wf-row-gap' }, [
          card.editId && onDelete ? h('button', {
            type: 'button',
            className: 'wf-btn wf-btn-danger',
            onClick: () => {
              const delId = card.editId;
              const candId = card.candidateId;
              close();
              onDelete(delId, candId);
            },
          }, '删除') : null,
          h('button', { type: 'button', className: 'wf-btn', onClick: close }, '取消'),
          h('button', {
            type: 'button',
            className: 'wf-btn wf-btn-accent',
            dataset: { wfSaveMove: '1' },
            onClick: submit,
          }, card.editId ? '更新移动' : '保存移动'),
        ]),
      ]),
    ]);

    attachHeaderDrag(headEl, pop);
    root.appendChild(pop);

    const rect = pop.getBoundingClientRect();
    if (card.pos) {
      const left = clamp(card.pos.left, 8, Math.max(8, window.innerWidth - rect.width - 8));
      const top = clamp(card.pos.top, 8, Math.max(8, window.innerHeight - rect.height - 8));
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
    } else {
      const dstRect = snapshotToRect(card.destSnapshot, card.destEl);
      const srcRect = snapshotToRect(card.sourceSnapshot, card.sourceEl);
      const pos = computeCardPosition(rect, dstRect, srcRect, card.anchorPoint);
      pop.style.left = `${pos.left}px`;
      pop.style.top = `${pos.top}px`;
    }
  }

  return { open, close, getCard, isDirty, focusInput, render };
}
