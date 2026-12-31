import { clampQuickChoicesPos, getOptionCandidateIds } from '../core/choices.mjs';
import { formatCandidateDisplay, formatCandidateShort } from '../core/utils.mjs';
import { h, svgIcon } from '../styles/overlay.css.mjs';

function button(className, dataset, onClick, content, { pressed, title, disabled } = {}) {
  return h('button', {
    type: 'button', className: 'wf-qc-button ' + className + (pressed ? ' wf-qc-selected' : ''),
    dataset, onClick, disabled, title, 'aria-label': title,
    'aria-pressed': pressed == null ? null : String(pressed),
  }, content);
}

function titleOf(step) {
  return step.kind === 'preference' ? step.title : step.dim.label;
}

export function applyQuickChoicesPos(cardEl, pos) {
  if (!cardEl || !pos) return;
  const rect = cardEl.getBoundingClientRect();
  const clamped = clampQuickChoicesPos(pos, rect, { width: window.innerWidth, height: window.innerHeight });
  cardEl.classList.add('is-dragged');
  cardEl.style.left = `${clamped.left}px`;
  cardEl.style.top = `${clamped.top}px`;
  cardEl.style.right = 'auto';
  cardEl.style.bottom = 'auto';
  cardEl.style.transform = 'none';
}

const lastTapByState = new WeakMap();

function attachQuickChoicesDrag({ handle, cardEl, dragShieldEl, state, getActiveCleanup, setActiveCleanup, onResetPos }) {
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return;
    e.preventDefault();
    e.stopPropagation();
    const prevCleanup = getActiveCleanup?.();
    if (prevCleanup) prevCleanup();

    const rect = cardEl.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const origLeft = rect.left;
    const origTop = rect.top;
    const pointerId = e.pointerId;
    let moved = false;
    let cleaned = false;

    if (dragShieldEl) dragShieldEl.hidden = false;
    try {
      if (typeof handle.setPointerCapture === 'function' && Number.isFinite(pointerId)) {
        handle.setPointerCapture(pointerId);
      }
    } catch {
      // Fallback to dragShieldEl + window capture listeners when pointer capture is unavailable
    }

    const onMove = (ev) => {
      if (Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      lastTapByState.delete(state);
      const next = clampQuickChoicesPos(
        { left: origLeft + dx, top: origTop + dy },
        rect,
        { width: window.innerWidth, height: window.innerHeight },
      );
      state.quickChoicesPos = next;
      cardEl.classList.add('is-dragged');
      cardEl.style.left = `${next.left}px`;
      cardEl.style.top = `${next.top}px`;
      cardEl.style.right = 'auto';
      cardEl.style.bottom = 'auto';
      cardEl.style.transform = 'none';
    };

    const finish = (ev) => {
      if (ev && ev.type !== 'blur' && Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) {
        return;
      }
      const isTapUp = Boolean(ev && ev.type === 'pointerup' && !moved);
      cleanup();
      if (!isTapUp) {
        lastTapByState.delete(state);
        return;
      }
      const now = Date.now();
      const prev = lastTapByState.get(state);
      if (prev && now - prev.time <= 450 && Math.hypot(startX - prev.x, startY - prev.y) <= 8) {
        lastTapByState.delete(state);
        if (state.quickChoicesPos && onResetPos) onResetPos();
      } else {
        lastTapByState.set(state, { time: now, x: startX, y: startY });
      }
    };

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (dragShieldEl) dragShieldEl.hidden = true;
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', finish, true);
      window.removeEventListener('blur', finish);
      try {
        if (typeof handle.releasePointerCapture === 'function' && Number.isFinite(pointerId)) {
          if (typeof handle.hasPointerCapture !== 'function' || handle.hasPointerCapture(pointerId)) {
            handle.releasePointerCapture(pointerId);
          }
        }
      } catch {
        // Ignore if capture was already released or handle was detached
      }
      if (getActiveCleanup?.() === cleanup) {
        setActiveCleanup?.(null);
      }
    };

    setActiveCleanup?.(cleanup);
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', finish, true);
    window.addEventListener('blur', finish);
  });
}

export function renderQuickChoices({
  choicesRoot, dragShieldEl, state, steps, thin,
  getActiveCleanup, setActiveCleanup, onResetPos,
  onCollapse, onOverview, onStep, onTogglePreference, onToggleChoice, onView,
}) {
  const prevCleanup = getActiveCleanup?.();
  if (prevCleanup) prevCleanup();

  const index = steps.findIndex((item) => item.key === state.quickChoicesStepKey);
  const step = steps[index];
  const pref = step.kind === 'preference';
  const { candidates, submitting, quickChoicesOverview: overview } = state;
  const draft = pref ? { status: state.prefStatus, optionIds: state.prefCandidateIds } : state.choiceDraftsByDim[step.dim.id];
  const toggle = pref ? onTogglePreference : (kind, id) => onToggleChoice(step.dim.id, kind, id);
  const multi = (pref ? state.selectionMode : step.dim.mode) === 'multi';
  const options = pref ? candidates : step.dim.options;
  const choice = (item) => {
    const pressed = draft?.status === 'preferred' && draft.optionIds.includes(item.id);
    const label = pref ? formatCandidateDisplay(item, candidates) : item.label;
    return button(thin ? 'wf-qc-option wf-qc-compact' : 'wf-qc-option', pref ? { wfQuickPref: item.id } : { wfQuickOption: item.id },
      () => toggle('preferred', item.id), [
        h('span', { className: 'wf-qc-mark' + (multi ? ' wf-qc-square' : '') }, pressed && svgIcon('check', 12)),
        h('span', { className: 'wf-qc-label' }, thin ? formatCandidateShort(item, candidates) : label),
      ], { pressed, disabled: submitting, title: label });
  };
  const neutral = [['deferred', '暂不选'], ['none_fit', '都不合适']].map(([kind, label]) =>
    button('wf-qc-neutral', { wfQuickNeutral: kind }, () => toggle(kind), label,
      { pressed: draft?.status === kind, disabled: submitting }));
  const grip = h('span', {
    className: 'wf-qc-grip',
    dataset: { wfQuickGrip: '1' },
    title: '拖动移位（双击复位）',
    'aria-hidden': 'true',
  }, svgIcon('grip', 13));
  const collapse = button('wf-qc-icon' + (thin ? ' wf-qc-collapse' : ''), { wfQuickCollapse: '1' }, onCollapse,
    svgIcon('chevronDown', 16), { title: '收起选择' });
  const resetOnDblclick = (e) => {
    if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return;
    lastTapByState.delete(state);
    if (state.quickChoicesPos && onResetPos) onResetPos();
  };
  const card = h('section', {
    className: 'wf-card wf-quick-choices' + (state.quickChoicesPos ? ' is-dragged' : '') + (thin ? ' is-thin' : ''),
    dataset: { wfQuickChoices: '1' }, 'aria-label': '快捷选择',
    onPointerdown: (e) => {
      if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) {
        lastTapByState.delete(state);
      }
      e.stopPropagation();
    },
    onMousedown: (e) => e.stopPropagation(),
    onClick: (e) => e.stopPropagation(),
  });
  let dragHandle;
  if (thin) {
    dragHandle = h('div', {
      className: 'wf-qc-row wf-qc-thin is-draggable',
      dataset: { wfQuickDrag: '1' },
      onDblclick: resetOnDblclick,
    }, [
      grip,
      h('strong', { title: '拖动移位（双击复位）' }, '候选偏好'),
      ...options.map(choice), ...neutral, collapse,
    ]);
    card.append(dragHandle);
  } else {
    const tabs = h('div', { className: 'wf-qc-tabs' }, steps.map((item) =>
      button('wf-qc-tab', { wfQuickStep: item.key }, () => onStep(item.key), [
        item.answered ? svgIcon('check', 14) : h('span', { className: 'wf-qc-dot' }),
        h('span', { className: 'wf-qc-truncate' }, item.shortLabel ?? (item.index + ' ' + titleOf(item))),
      ], { title: titleOf(item) + (item.answered ? ' · 已选' : ' · 未选'), pressed: item === step && !overview })));
    const spacer = h('span', {
      className: 'wf-qc-spacer',
      dataset: { wfQuickSpacer: '1' },
      title: '拖动移位（双击复位）',
      'aria-hidden': 'true',
    });
    dragHandle = h('div', {
      className: 'wf-qc-row wf-qc-head is-draggable',
      dataset: { wfQuickDrag: '1' },
      onDblclick: resetOnDblclick,
    }, [
      grip,
      tabs,
      spacer,
      button('', { wfQuickOverview: '1' }, onOverview, [svgIcon('list', 14), overview ? '返回逐题' : '全部维度']),
      collapse,
    ]);
    card.append(dragHandle);
    if (overview) {
      card.append(h('div', { className: 'wf-qc-body' }, steps.map((item) =>
        button('wf-qc-line', { wfQuickJump: item.key }, () => onStep(item.key), [
          h('strong', null, titleOf(item)), h('span', { className: 'wf-qc-summary' }, item.summary), svgIcon('chevron', 14),
        ]))));
    } else {
      const rows = options.map((item) => {
        const ids = pref ? [item.id] : getOptionCandidateIds(item);
        const targets = !ids.length && item.anchor ? [step.dim.whenCandidate] : ids;
        const views = targets.map((id) => {
          const short = formatCandidateShort(id, candidates);
          const label = !id ? '定位查看 ↗' : item.anchor ? short + ' · 定位 ↗' : short + ' ↗';
          return button('wf-qc-view', { wfQuickView: id ?? '', wfQuickViewOpt: item.id }, () => onView(id, item.anchor), label,
            { title: label + ' · ' + item.label, disabled: submitting });
        });
        return h('div', { className: 'wf-qc-row wf-qc-item' }, [choice(item), ...views]);
      });
      const only = step.dim?.whenCandidate;
      card.append(
        h('div', { className: 'wf-qc-body', role: 'group', 'aria-label': titleOf(step) }, [
          h('div', { className: 'wf-qc-row wf-qc-title' }, [
            h('strong', null, titleOf(step)),
            only && h('small', null, '仅' + formatCandidateShort(only, candidates)),
            multi && h('small', null, '可多选'),
          ]),
          ...rows,
        ]),
        h('div', { className: 'wf-qc-row wf-qc-foot' }, [
          ...neutral,
          button('wf-qc-prev', { wfQuickPrev: '1' }, () => onStep(steps[index - 1].key),
            [svgIcon('chevronLeft', 13), '上一项'], { disabled: index === 0 }),
          steps[index + 1]
            ? button('wf-qc-primary', { wfQuickNext: '1' }, () => onStep(steps[index + 1].key), ['下一项', svgIcon('chevron', 13)])
            : button('wf-qc-primary', { wfQuickAll: '1' }, onOverview, '全部维度'),
        ]),
      );
    }
  }

  attachQuickChoicesDrag({
    handle: dragHandle,
    cardEl: card,
    dragShieldEl,
    state,
    getActiveCleanup,
    setActiveCleanup,
    onResetPos,
  });

  // Replacing buttons must not drop keyboard focus or reset a long question on each toggle.
  const focused = choicesRoot.getRootNode().activeElement;
  const hadFocus = choicesRoot.contains(focused);
  const scrollTop = choicesRoot.querySelector('.wf-qc-body')?.scrollTop;
  const sameStep = choicesRoot.querySelector('[data-wf-quick-step][aria-pressed="true"]')?.dataset.wfQuickStep === step.key;
  choicesRoot.replaceChildren(card);
  if (state.quickChoicesPos) applyQuickChoicesPos(card, state.quickChoicesPos);
  if (sameStep && scrollTop && !overview) card.querySelector('.wf-qc-body').scrollTop = scrollTop;
  const active = card.querySelector('[data-wf-quick-step][aria-pressed="true"]');
  active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (hadFocus) {
    const next = [...card.querySelectorAll('button')].find((el) =>
      !el.disabled && JSON.stringify(el.dataset) === JSON.stringify(focused.dataset));
    (next ?? active ?? card.querySelector('button'))?.focus({ preventScroll: true });
  }
}
