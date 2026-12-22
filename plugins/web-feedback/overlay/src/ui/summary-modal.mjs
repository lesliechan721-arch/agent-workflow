import { countAnsweredVisibleDimensions, getVisibleDimensions } from '../core/choices.mjs';
import { isImeEvent } from '../core/dom.mjs';
import { formatCandidateDisplay, formatCandidateShort, formatRemaining } from '../core/utils.mjs';
import { h, svgIcon } from '../styles/overlay.css.mjs';
import { buildNotesListNode } from './quick-list.mjs';

export function buildModalFooterNode({
  modalRoot,
  state,
  totalAttachmentCount,
  hasMissingAttachments,
  getActiveTransport,
  buildOfflineMarkdown,
  onRefreshReceiverHealth,
  onConnectInlinePairCode,
  onDisconnectInlinePairCode,
  onSubmitBatch,
  onUnlockForPull,
  onCopyOfflineMarkdown,
  onDownloadJson,
  onToggleMdPreview,
  onTogglePairPanel,
}) {
  const foot = h('div', { className: 'wf-modal-foot' });
  const attCount = totalAttachmentCount();
  const missing = hasMissingAttachments();
  const transport = getActiveTransport();
  const isDirectConnected = state.source !== 'chrome-extension' && state.source !== 'agent-browser' && Boolean(state.inlinePairing && state.receiver.connected);
  const isExtConnected = state.source === 'chrome-extension' && state.receiver.connected;
  const isConnected = isDirectConnected || isExtConnected;

  if (missing) {
    foot.appendChild(h('div', { className: 'wf-banner is-warn', role: 'alert' },
      '检测到刷新前遗留的图片占位，请编辑对应批注重新粘贴或移除缺失图片后再发送。'));
  }

  if (state.source === 'chrome-extension') {
    if (state.receiver.connected) {
      foot.appendChild(h('div', { className: 'wf-status-row is-local' }, [
        h('span', { style: { fontWeight: '600' } },
          `已连接本地接收器${state.receiver.outLabel ? ` · ${state.receiver.outLabel}` : ''}`),
        h('span', { className: 'mono tabular', dataset: { wfTtlClock: '1' } },
          `剩余 ${formatRemaining(state.receiver.expiresAt)}`),
      ]));
    } else {
      foot.appendChild(h('div', { className: 'wf-status-row is-offline' }, [
        h('span', { style: { fontWeight: '600' } },
          state.receiver.error || '未连接本地接收器（请点击扩展图标粘贴配对码）'),
        h('button', {
          type: 'button', className: 'wf-mini-btn', onClick: onRefreshReceiverHealth,
        }, [svgIcon('refresh', 11), '重新检查']),
      ]));
    }
  } else if (state.source === 'agent-browser') {
    foot.appendChild(h('div', { className: 'wf-status-row is-info' }, [
      h('span', { style: { fontWeight: '600' } },
        state.lockedForPull ? '已锁定 · 请回到对话告知 Agent 拉取' : '受控浏览器模式'),
      h('span', { className: 'tabular' }, attCount > 0 ? `${state.annotations.length} 条批注 · ${attCount} 张图` : `${state.annotations.length} 条批注`),
    ]));
  } else if (isDirectConnected) {
    const rightControls = [
      h('span', { className: 'mono tabular', dataset: { wfTtlClock: '1' } },
        `剩余 ${formatRemaining(state.receiver.expiresAt)}`),
    ];
    if (!state.inlinePairing.autoPaired) {
      rightControls.push(
        h('button', {
          type: 'button', className: 'wf-mini-btn', onClick: onRefreshReceiverHealth,
        }, [svgIcon('refresh', 11), '刷新']),
        h('button', {
          type: 'button', className: 'wf-mini-btn', onClick: onDisconnectInlinePairCode,
        }, '断开'),
      );
    }
    foot.appendChild(h('div', { className: 'wf-status-row is-local' }, [
      h('span', { style: { fontWeight: '600' } }, '已连接本地接收器'),
      h('div', { className: 'wf-row-gap' }, rightControls),
    ]));
  } else {
    if (state.receiver.error) {
      foot.appendChild(h('div', { className: 'wf-status-row is-offline' }, [
        h('span', { style: { fontWeight: '600' } }, state.receiver.error),
      ]));
    }
    if (state.pairPanelOpen || state.pairError) {
      const pairInput = h('input', {
        type: 'text',
        className: 'wf-input mono',
        placeholder: '粘贴配对码（http://127.0.0.1:端口#令牌）...',
        autocomplete: 'off',
        spellcheck: false,
        value: state.pairInputValue,
        onInput: (e) => {
          state.pairInputValue = e.target.value;
          state.pairError = null;
        },
        onKeydown: (e) => {
          if (isImeEvent(e)) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            onConnectInlinePairCode();
          }
        },
      });
      foot.appendChild(h('div', { className: 'wf-pair-row' }, [
        pairInput,
        h('button', {
          type: 'button',
          className: 'wf-btn wf-btn-primary',
          onClick: onConnectInlinePairCode,
        }, [svgIcon('link', 12), '连接']),
      ]));
      if (state.pairError) {
        foot.appendChild(h('div', { className: 'wf-inline-error', role: 'alert' }, state.pairError));
      }
    }
  }

  const actionsRow = h('div', { className: 'wf-row-between' });
  const noteText = attCount > 0 && !isConnected && transport.kind === 'offline-export'
    ? '仅用于反馈收集，不代表接受或定稿 · 含图片建议下载 JSON'
    : '仅用于反馈收集，不代表接受或定稿';
  const leftMeta = h('span', { className: 'wf-subtle-note' }, noteText);

  const btnGroup = h('div', { className: 'wf-row-gap' });

  if (transport.kind === 'extension-bridge' || transport.kind === 'direct-receiver-http') {
    btnGroup.appendChild(h('button', {
      type: 'button',
      className: 'wf-btn wf-btn-accent',
      disabled: state.submitting || missing || !state.receiver.connected,
      dataset: { wfSubmitBtn: '1' },
      onClick: onSubmitBatch,
    }, [svgIcon('send', 13), state.submitting ? '发送中...' : '发送反馈']));
  } else if (transport.kind === 'agent-browser-pull') {
    btnGroup.appendChild(h('button', {
      type: 'button',
      className: 'wf-btn wf-btn-accent',
      disabled: missing,
      dataset: { wfLockPullBtn: '1' },
      onClick: () => {
        if (state.lockedForPull) onUnlockForPull();
        else onSubmitBatch();
      },
    }, [svgIcon('lock', 13), state.lockedForPull ? '解锁编辑' : '锁定本轮']));
  }

  btnGroup.appendChild(h('button', {
    type: 'button',
    className: isConnected || transport.kind === 'agent-browser-pull' ? 'wf-btn' : 'wf-btn wf-btn-primary',
    dataset: { wfCopyMdBtn: '1' },
    onClick: onCopyOfflineMarkdown,
  }, [svgIcon('copy', 13), '复制 Markdown']));

  btnGroup.appendChild(h('button', {
    type: 'button',
    className: 'wf-btn',
    dataset: { wfDownloadJsonBtn: '1' },
    disabled: missing,
    onClick: onDownloadJson,
  }, [svgIcon('download', 13), '下载 JSON']));

  btnGroup.appendChild(h('button', {
    type: 'button',
    className: 'wf-btn',
    onClick: onToggleMdPreview,
  }, state.showMdPreview ? '收起预览' : '预览 Markdown'));

  if (state.source !== 'chrome-extension' && state.source !== 'agent-browser' && !isDirectConnected) {
    btnGroup.appendChild(h('button', {
      type: 'button',
      className: 'wf-btn',
      dataset: { wfPairToggle: '1' },
      'aria-expanded': String(Boolean(state.pairPanelOpen || state.pairError)),
      onClick: () => {
        onTogglePairPanel();
        if (state.pairPanelOpen) {
          const inp = modalRoot.querySelector('.wf-pair-row input');
          if (inp) inp.focus();
        }
      },
    }, [svgIcon('link', 12), '连接接收器']));
  }

  actionsRow.appendChild(leftMeta);
  actionsRow.appendChild(btnGroup);
  foot.appendChild(actionsRow);

  if (state.showMdPreview) {
    foot.appendChild(h('pre', { className: 'wf-md-preview' }, buildOfflineMarkdown()));
  }

  if (state.deliveryBanner) {
    foot.appendChild(h('div', {
      className: `wf-banner is-${state.deliveryBanner.kind}`,
      role: 'status',
    }, state.deliveryBanner.text));
  }

  return foot;
}

function buildPreferenceSection({ state, isMulti, candidates, onTogglePreference }) {
  if (!isMulti || !candidates) return null;
  return h('section', { dataset: { wfPrefSection: '1' } }, [
    h('h3', { className: 'wf-section-title' },
      state.selectionMode === 'multi' ? '候选偏好（可多选）' : '候选偏好'),
    h('div', { className: 'wf-pref-chips' }, [
      ...candidates.map((c) => h('button', {
        type: 'button',
        className: 'wf-pref-chip',
        disabled: state.submitting,
        dataset: { wfPrefCand: c.id },
        'aria-pressed': String(state.prefStatus === 'preferred' && state.prefCandidateIds.includes(c.id)),
        onClick: () => onTogglePreference('preferred', c.id),
      }, formatCandidateDisplay(c, candidates))),
      h('button', {
        type: 'button',
        className: 'wf-pref-chip is-neutral',
        disabled: state.submitting,
        'aria-pressed': String(state.prefStatus === 'deferred'),
        onClick: () => onTogglePreference('deferred'),
      }, '暂不选'),
      h('button', {
        type: 'button',
        className: 'wf-pref-chip is-neutral',
        disabled: state.submitting,
        'aria-pressed': String(state.prefStatus === 'none_fit'),
        onClick: () => onTogglePreference('none_fit'),
      }, '都不合适'),
    ]),
  ]);
}

function buildChoicesSection({
  state,
  candidates,
  choices,
  preference,
  onToggleChoice,
  onViewCandidateFromChoice,
}) {
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const visibleDims = getVisibleDimensions(choices, preference);
  const { answered, total } = countAnsweredVisibleDimensions(choices, state.choiceDraftsByDim, preference);

  return h('section', { dataset: { wfChoicesSection: '1' } }, [
    h('div', { className: 'wf-choices-head' }, [
      h('h3', { className: 'wf-section-title' }, '细项偏好（可选）'),
      h('span', { className: 'wf-choices-count tabular', dataset: { wfChoicesCount: '1' } }, `已选 ${answered} / ${total}`),
    ]),
    visibleDims.length === 0
      ? h('div', { className: 'wf-empty' }, '请先选择上方候选偏好以展开关联细项')
      : h('div', { className: 'wf-dim-list' }, visibleDims.map((dim) => {
          const draft = (state.choiceDraftsByDim && Object.hasOwn(state.choiceDraftsByDim, dim.id) && state.choiceDraftsByDim[dim.id])
            || { status: 'unanswered', optionIds: [] };
          const isMultiDim = dim.mode === 'multi';
          const badges = [];
          if (dim.whenCandidate) {
            badges.push(h('span', { className: 'wf-dim-badge' }, `仅${formatCandidateShort(dim.whenCandidate, candidates)}`));
          }
          if (isMultiDim) {
            badges.push(h('span', { className: 'wf-dim-badge' }, '可多选'));
          }

          return h('div', {
            className: 'wf-dim-card',
            role: 'group',
            'aria-label': dim.label,
            dataset: { wfChoiceDim: dim.id },
          }, [
            h('div', { className: 'wf-dim-head' }, [
              h('h4', { className: 'wf-dim-title' }, dim.label),
              badges.length > 0 ? h('div', { className: 'wf-dim-badges' }, badges) : null,
            ]),
            ...dim.options.map((opt) => {
              const pressed = draft.status === 'preferred' && Array.isArray(draft.optionIds) && draft.optionIds.includes(opt.id);
              return h('div', { className: 'wf-dim-opt-row' }, [
                h('button', {
                  type: 'button',
                  className: `wf-dim-opt-btn${isMultiDim ? ' is-multi' : ''}`,
                  disabled: state.submitting,
                  dataset: { wfChoiceOpt: `${dim.id}:${opt.id}` },
                  'aria-pressed': String(pressed),
                  onClick: () => onToggleChoice(dim.id, 'preferred', opt.id),
                }, opt.label),
                opt.candidateId ? h('button', {
                  type: 'button',
                  className: 'wf-dim-view-btn',
                  disabled: state.submitting,
                  dataset: { wfViewCand: opt.candidateId },
                  'aria-label': `查看${formatCandidateShort(opt.candidateId, candidates)} · ${dim.label}`,
                  onClick: () => onViewCandidateFromChoice(opt.candidateId),
                }, '查看方案 ↗') : null,
              ]);
            }),
            h('div', { className: 'wf-dim-neutral' }, [
              h('button', {
                type: 'button',
                className: 'wf-dim-opt-btn',
                disabled: state.submitting,
                dataset: { wfChoiceNeutral: `${dim.id}:deferred` },
                'aria-pressed': String(draft.status === 'deferred'),
                onClick: () => onToggleChoice(dim.id, 'deferred'),
              }, '暂不选'),
              h('button', {
                type: 'button',
                className: 'wf-dim-opt-btn',
                disabled: state.submitting,
                dataset: { wfChoiceNeutral: `${dim.id}:none_fit` },
                'aria-pressed': String(draft.status === 'none_fit'),
                onClick: () => onToggleChoice(dim.id, 'none_fit'),
              }, '都不合适'),
            ]),
          ]);
        })),
  ]);
}

export function renderModal(ctx) {
  const {
    modalRoot,
    state,
    isMulti,
    candidates,
    choices,
    preference,
    hasAnyStylePreview,
    onClose,
    onToggleCompareOriginal,
    onBackToSummary,
    onRestoreHidden,
    onTogglePreference,
    onToggleChoice,
    onViewCandidateFromChoice,
    onSummaryNoteInput,
    onAddPageNote,
    onClearAll,
    onJumpOrEdit,
    onDelete,
  } = ctx;

  modalRoot.textContent = '';
  if (!state.visible || !state.summaryOpen) return;

  // When comparing original page from inside the summary modal, collapse to bottom contrast bar.
  if (state.summaryCollapsedForCompare) {
    const bar = h('div', {
      className: 'wf-contrast-bar',
      role: 'region',
      'aria-label': '对比原貌状态条',
      dataset: { wfContrastBar: '1' },
      onPointerdown: (e) => e.stopPropagation(),
      onMousedown: (e) => e.stopPropagation(),
      onClick: (e) => e.stopPropagation(),
    }, [
      h('span', { className: 'wf-contrast-label' },
        state.compareOriginalMode ? '正在查看：页面原貌' : '正在查看：微调预览'),
      h('button', {
        type: 'button',
        className: 'wf-contrast-btn',
        dataset: { wfCompareOrig: '1' },
        'aria-pressed': String(Boolean(state.compareOriginalMode)),
        onClick: () => onToggleCompareOriginal({ fromSummary: true }),
      }, [svgIcon('eye', 12), state.compareOriginalMode ? '切换微调预览' : '切换页面原貌']),
      h('button', {
        type: 'button',
        className: 'wf-contrast-btn is-primary',
        dataset: { wfBackToSummary: '1' },
        onClick: onBackToSummary,
      }, '返回汇总'),
    ]);
    modalRoot.appendChild(bar);
    return;
  }

  const hasChoices = Array.isArray(choices) && choices.length > 0;

  const backdrop = h('div', {
    className: 'wf-modal-backdrop',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '反馈汇总',
    onPointerdown: (e) => e.stopPropagation(),
    onMousedown: (e) => e.stopPropagation(),
    onClick: (e) => {
      e.stopPropagation();
      if (e.target === backdrop) onClose();
    },
  });

  const prefSection = buildPreferenceSection({ state, isMulti, candidates, onTogglePreference });
  const choicesSection = buildChoicesSection({
    state,
    candidates,
    choices,
    preference,
    onToggleChoice,
    onViewCandidateFromChoice,
  });

  const notesSection = h('section', null, [
    h('h3', { className: 'wf-section-title' }, `批注（${state.annotations.length}）`),
    buildNotesListNode({ state, isMulti, candidates, onJumpOrEdit, onDelete, onRestoreHidden }),
  ]);

  const summaryNoteSection = h('section', null, [
    h('h3', { className: 'wf-section-title' }, '总备注（可选）'),
    h('textarea', {
      className: 'wf-textarea',
      dataset: { wfSummaryNote: '1' },
      style: { minHeight: '60px' },
      placeholder: '补充整体建议（可选）...',
      disabled: state.submitting,
      value: state.summaryNote,
      onInput: onSummaryNoteInput,
    }),
  ]);

  const bodyNode = hasChoices
    ? h('div', { className: 'wf-modal-columns', dataset: { wfModalColumns: '1' } }, [
        h('div', { className: 'wf-modal-col' }, [prefSection, choicesSection]),
        h('div', { className: 'wf-modal-col' }, [notesSection, summaryNoteSection]),
      ])
    : h('div', { className: 'wf-modal-body' }, [prefSection, notesSection, summaryNoteSection]);

  const modal = h('div', { className: `wf-card wf-modal${hasChoices ? ' is-dual-col' : ''}` }, [
    h('div', { className: 'wf-modal-head' }, [
      h('h2', { className: 'wf-modal-title' }, '反馈汇总'),
      h('div', { className: 'wf-row-gap' }, [
        (hasAnyStylePreview || state.compareOriginalMode) && onToggleCompareOriginal ? h('button', {
          type: 'button',
          className: 'wf-mini-btn',
          dataset: { wfCompareOrig: '1' },
          'aria-pressed': String(Boolean(state.compareOriginalMode)),
          onClick: () => onToggleCompareOriginal({ fromSummary: true }),
        }, [svgIcon('eye', 11), state.compareOriginalMode ? '恢复预览' : '对比原貌']) : null,
        h('button', {
          type: 'button',
          className: 'wf-mini-btn',
          disabled: state.submitting,
          onClick: onAddPageNote,
        }, '+ 补充整页意见'),
        state.annotations.length > 0 ? h('button', {
          type: 'button',
          className: 'wf-mini-btn',
          disabled: state.submitting,
          onClick: onClearAll,
        }, '清空全部') : null,
        h('button', {
          type: 'button',
          className: 'wf-icon-btn',
          'aria-label': '关闭汇总卡',
          onClick: onClose,
        }, svgIcon('close', 15)),
      ]),
    ]),
    bodyNode,
    buildModalFooterNode(ctx),
  ]);

  backdrop.appendChild(modal);
  modalRoot.appendChild(backdrop);
}
