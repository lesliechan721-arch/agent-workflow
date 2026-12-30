import { getOptionCandidateIds } from '../core/choices.mjs';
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

export function renderQuickChoices({
  choicesRoot, state, steps, thin, onAlign, onCollapse, onOverview, onStep,
  onTogglePreference, onToggleChoice, onView,
}) {
  const index = steps.findIndex((item) => item.key === state.quickChoicesStepKey);
  const step = steps[index];
  const pref = step.kind === 'preference';
  const { candidates, submitting, quickChoicesAlign: align, quickChoicesOverview: overview } = state;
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
  const position = h('div', { className: 'wf-qc-position', role: 'group', 'aria-label': '浮卡停靠位置' },
    [['left', '左下'], ['center', '居中'], ['right', '右下']].map(([side, name]) =>
      button('wf-qc-icon', { wfQuickAlign: side }, () => onAlign(side), svgIcon('align-' + side, 15),
        { title: '停靠' + name, pressed: align === side })));
  const collapse = button('wf-qc-icon', { wfQuickCollapse: '1' }, onCollapse, svgIcon('chevronDown', 16), { title: '收起选择' });
  const card = h('section', {
    className: 'wf-card wf-quick-choices wf-qc-' + align + (thin ? ' is-thin' : ''),
    dataset: { wfQuickChoices: '1' }, 'aria-label': '快捷选择',
    onPointerdown: (e) => e.stopPropagation(),
    onMousedown: (e) => e.stopPropagation(),
    onClick: (e) => e.stopPropagation(),
  });
  if (thin) {
    card.append(h('div', { className: 'wf-qc-row wf-qc-thin' }, [
      h('strong', null, '候选偏好'), ...options.map(choice), ...neutral, position, collapse,
    ]));
  } else {
    const tabs = h('div', { className: 'wf-qc-tabs' }, steps.map((item) =>
      button('wf-qc-tab', { wfQuickStep: item.key }, () => onStep(item.key), [
        item.answered ? svgIcon('check', 14) : h('span', { className: 'wf-qc-dot' }),
        h('span', { className: 'wf-qc-truncate' }, item.shortLabel ?? (item.index + ' ' + titleOf(item))),
      ], { title: titleOf(item) + (item.answered ? ' · 已选' : ' · 未选'), pressed: item === step && !overview })));
    card.append(h('div', { className: 'wf-qc-row wf-qc-head' }, [
      tabs,
      button('', { wfQuickOverview: '1' }, onOverview, [svgIcon('list', 14), overview ? '返回逐题' : '全部维度']),
      position, collapse,
    ]));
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

  // Replacing buttons must not drop keyboard focus or reset a long question on each toggle.
  const focused = choicesRoot.getRootNode().activeElement;
  const hadFocus = choicesRoot.contains(focused);
  const scrollTop = choicesRoot.querySelector('.wf-qc-body')?.scrollTop;
  const sameStep = choicesRoot.querySelector('[data-wf-quick-step][aria-pressed="true"]')?.dataset.wfQuickStep === step.key;
  choicesRoot.replaceChildren(card);
  if (sameStep && scrollTop && !overview) card.querySelector('.wf-qc-body').scrollTop = scrollTop;
  const active = card.querySelector('[data-wf-quick-step][aria-pressed="true"]');
  active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (hadFocus) {
    const next = [...card.querySelectorAll('button')].find((el) =>
      !el.disabled && JSON.stringify(el.dataset) === JSON.stringify(focused.dataset));
    (next ?? active ?? card.querySelector('button'))?.focus({ preventScroll: true });
  }
}
