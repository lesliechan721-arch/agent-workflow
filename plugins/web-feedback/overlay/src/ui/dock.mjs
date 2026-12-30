import { isImeEvent } from '../core/dom.mjs';
import { formatCandidateDisplay, formatCandidateShort } from '../core/utils.mjs';
import { h, svgIcon } from '../styles/overlay.css.mjs';

export function attachDockDrag({ handle, dockEl, dragShieldEl, state, getActiveCleanup, setActiveCleanup }) {
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const prevCleanup = getActiveCleanup();
    if (prevCleanup) prevCleanup();

    const rect = dockEl.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const origLeft = rect.left;
    const origTop = rect.top;
    const pointerId = e.pointerId;
    let moved = false;
    let cleaned = false;

    dragShieldEl.hidden = false;
    try {
      if (typeof handle.setPointerCapture === 'function' && Number.isFinite(pointerId)) {
        handle.setPointerCapture(pointerId);
      }
    } catch {
      // Fallback to dragShieldEl + window listeners when pointer capture is unavailable
    }

    const onMove = (ev) => {
      if (Number.isFinite(pointerId) && Number.isFinite(ev.pointerId) && ev.pointerId !== pointerId) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
      const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
      const left = Math.min(maxLeft, Math.max(8, origLeft + dx));
      const top = Math.min(maxTop, Math.max(8, origTop + dy));
      state.dockPos = { left, top };
      dockEl.classList.add('is-dragged');
      dockEl.style.transform = 'none';
      dockEl.style.left = `${Math.round(left)}px`;
      dockEl.style.top = `${Math.round(top)}px`;
      dockEl.style.bottom = 'auto';
    };
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      dragShieldEl.hidden = true;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      window.removeEventListener('blur', cleanup);
      try {
        if (typeof handle.releasePointerCapture === 'function' && Number.isFinite(pointerId)) {
          if (typeof handle.hasPointerCapture !== 'function' || handle.hasPointerCapture(pointerId)) {
            handle.releasePointerCapture(pointerId);
          }
        }
      } catch {
        // Ignore if capture was already released or handle was detached
      }
      if (getActiveCleanup() === cleanup) {
        setActiveCleanup(null);
      }
    };
    setActiveCleanup(cleanup);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
    window.addEventListener('blur', cleanup);
  });
}

function preventFocusSteal(e) {
  e.preventDefault();
  e.stopPropagation();
}

export function renderDock({
  dockRoot,
  dragShieldEl,
  state,
  isMulti,
  candidates,
  getActiveCleanup,
  setActiveCleanup,
  onResetDockPos,
  onSwitchCandidate,
  onCycleCandidate,
  onSetTool,
  quickProgress,
  quickExpanded,
  onToggleQuickChoices,
  onToggleList,
  onOpenSummary,
  restoreSwitcherFocus = false,
}) {
  const prevCleanup = getActiveCleanup();
  if (prevCleanup) prevCleanup();
  dockRoot.textContent = '';
  if (!state.visible) return;

  const tipEl = h('div', { className: 'wf-dock-tip', hidden: true, role: 'tooltip' });

  function showTip(btn, text) {
    if (!text) return;
    tipEl.textContent = text;
    tipEl.hidden = false;
    const br = btn.getBoundingClientRect();
    const tr = tipEl.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - tr.width - 8, br.left + (br.width - tr.width) / 2));
    const above = br.top - tr.height - 8;
    const top = above >= 8 ? above : Math.min(window.innerHeight - tr.height - 8, br.bottom + 8);
    tipEl.style.left = `${Math.round(left)}px`;
    tipEl.style.top = `${Math.round(top)}px`;
  }

  function hideTip() {
    tipEl.hidden = true;
  }

  const dock = h('div', {
    className: `wf-dock${state.dockPos ? ' is-dragged' : ''}`,
    role: 'toolbar',
    'aria-label': 'Web Feedback 底部浮动工具岛',
    dataset: { wfDock: '1' },
    style: state.dockPos
      ? { left: `${Math.round(state.dockPos.left)}px`, top: `${Math.round(state.dockPos.top)}px`, bottom: 'auto', transform: 'none' }
      : {},
    onPointerdown: (e) => e.stopPropagation(),
    onMousedown: (e) => e.stopPropagation(),
    onClick: (e) => e.stopPropagation(),
  });

  const grip = h('button', {
    type: 'button',
    className: 'wf-grip',
    title: '拖动移位（双击居中复位）',
    'aria-label': '拖动底部工具岛位置，双击复位',
    onMousedown: preventFocusSteal,
    onDblclick: onResetDockPos,
  }, svgIcon('grip', 14));
  attachDockDrag({ handle: grip, dockEl: dock, dragShieldEl, state, getActiveCleanup, setActiveCleanup });
  dock.appendChild(grip);

  // Multi-candidate switcher (COMPLETELY ABSENT in single-page mode)
  // Bare ArrowLeft / ArrowRight switches ONLY when focus is inside [data-wf-cand-switch].
  if (isMulti && candidates) {
    const switcher = h('div', {
      className: 'wf-seg',
      role: 'group',
      'aria-label': '候选方案切换',
      dataset: { wfCandSwitch: '1' },
      onKeydown: (e) => {
        if (isImeEvent(e) || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          e.stopPropagation();
          onCycleCandidate(e.key === 'ArrowLeft' ? -1 : 1, { restoreFocus: true });
        }
      },
    }, candidates.map((c) => {
      const tipText = `${formatCandidateDisplay(c, candidates)}（聚焦切换器后可用 ←/→ 切换）`;
      const btn = h('button', {
        type: 'button',
        className: 'wf-cand-btn',
        title: tipText,
        'aria-pressed': String(state.activeCandidateId === c.id),
        dataset: { wfCandId: c.id },
        onPointerdown: (e) => e.stopPropagation(),
        onMousedown: (e) => e.stopPropagation(),
        onClick: () => onSwitchCandidate(c.id),
        onMouseenter: () => showTip(btn, tipText),
        onMouseleave: hideTip,
        onBlur: hideTip,
      }, formatCandidateShort(c, candidates));
      return btn;
    }));
    dock.appendChild(switcher);
    dock.appendChild(h('span', { className: 'wf-div' }));
  }

  // Compact icon annotation tools (Scheme B + restored zero-DOM-mutation Move intent)
  const tools = [
    { id: 'browse', label: '浏览', tip: '浏览页面（悬停按 Alt+X 或 Alt+点击 直接抓元素）', icon: 'pointer' },
    { id: 'element', label: '点选', tip: '点选元素（浏览态也可悬停按 Alt+X 或 Alt+点击）', icon: 'target' },
    { id: 'text', label: '划词', tip: '划词批注（拖动选中正文文本）', icon: 'text' },
    { id: 'area', label: '框选', tip: '框选区域（按住拖拽框选任意区域）', icon: 'area' },
    { id: 'move-pick-source', label: '移动', tip: '移动元素（按住拖线到目标或依次点选源与落点，零改写页面结构）', icon: 'move', dataTool: 'move' },
    { id: 'page', label: '整页', tip: '整页意见（记录针对当前页面的整体反馈）', icon: 'page' },
  ];
  for (const t of tools) {
    const isPressed = t.id === 'move-pick-source'
      ? (state.tool === 'move-pick-source' || state.tool === 'move-pick-dest')
      : state.tool === t.id;
    const btn = h('button', {
      type: 'button',
      className: 'wf-tool-btn is-icon-only',
      dataset: { wfTool: t.dataTool || t.id },
      'aria-pressed': String(isPressed),
      'aria-label': t.label,
      title: t.tip,
      onPointerdown: preventFocusSteal,
      onMousedown: preventFocusSteal,
      onClick: () => {
        hideTip();
        onSetTool(t.id);
      },
      onMouseenter: () => showTip(btn, t.tip),
      onMouseleave: hideTip,
      onFocus: () => showTip(btn, t.tip),
      onBlur: hideTip,
    }, [svgIcon(t.icon, 15)]);
    dock.appendChild(btn);
  }

  dock.appendChild(h('span', { className: 'wf-div' }));

  if (quickProgress) {
    const progress = `${quickProgress.answered}/${quickProgress.total}`;
    dock.appendChild(h('button', {
      type: 'button',
      className: 'wf-tool-btn wf-qc-toggle' + (quickExpanded ? ' wf-qc-open' : ''),
      dataset: { wfChoicesToggle: '1' },
      'aria-expanded': String(quickExpanded),
      'aria-label': '选择 ' + progress,
      title: quickExpanded ? '收起选择' : '展开选择',
      onPointerdown: preventFocusSteal,
      onMousedown: preventFocusSteal,
      onClick: onToggleQuickChoices,
    }, [
      h('span', { className: 'wf-qc-symbol' }, svgIcon('sliders', 13)),
      h('span', { className: 'tabular' }, [h('span', { className: 'wf-qc-toggle-word' }, '选择 '), progress]),
    ]));
  }

  const listTip = `批注轻清单（共 ${state.annotations.length} 条）`;
  const listBtn = h('button', {
    type: 'button',
    className: 'wf-tool-btn',
    dataset: { wfListToggle: '1' },
    'aria-pressed': String(state.listOpen),
    'aria-label': listTip,
    title: listTip,
    onPointerdown: preventFocusSteal,
    onMousedown: preventFocusSteal,
    onClick: () => {
      hideTip();
      onToggleList();
    },
    onMouseenter: () => showTip(listBtn, listTip),
    onMouseleave: hideTip,
    onBlur: hideTip,
  }, [svgIcon('list', 14), h('span', { className: 'tabular' }, String(state.annotations.length))]);
  dock.appendChild(listBtn);

  const ctaBtn = h('button', {
    type: 'button',
    className: 'wf-cta',
    dataset: { wfSummaryBtn: '1' },
    onPointerdown: preventFocusSteal,
    onMousedown: preventFocusSteal,
    onClick: () => {
      hideTip();
      onOpenSummary();
    },
  }, [
    svgIcon(state.source === 'agent-browser' ? 'check' : 'send', 13),
    h('span', null, [
      '完成',
      h('span', { className: 'wf-cta-extra' }, '/发送'),
    ]),
  ]);
  dock.appendChild(ctaBtn);

  dockRoot.appendChild(dock);
  dockRoot.appendChild(tipEl);

  if (restoreSwitcherFocus) {
    const activeBtn = dock.querySelector('[data-wf-cand-switch="1"] .wf-cand-btn[aria-pressed="true"]');
    if (activeBtn && typeof activeBtn.focus === 'function') {
      activeBtn.focus({ preventScroll: true });
    }
  }
}
