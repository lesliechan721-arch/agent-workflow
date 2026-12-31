import { ALLOWED_MIMES, MAX_BATCH_IMAGES, MAX_IMAGE_BYTES, MAX_PAYLOAD_BYTES } from '../core/constants.mjs';
import { isImeEvent } from '../core/dom.mjs';
import { describeTargetShort, snapshotElement } from '../core/snapshot.mjs';
import {
  captureGhostRect,
  colorToPickerHex,
  computeNetStyleTweaks,
  computeNetTextOverride,
  MAX_TEXT_OVERRIDE_LEN,
  normalizeStyleCompare,
  readElementStyleBaseline,
  STYLE_PROP_LABELS,
  validateStyleValue,
} from '../core/style-tweak.mjs';
import {
  decodedBase64Bytes,
  detectMagicMime,
  formatBytes,
  generateUuid,
  kindLabel,
  sanitizeFilename,
  uint8ToBase64,
} from '../core/utils.mjs';
import { h, svgIcon } from '../styles/overlay.css.mjs';

export async function processImageFile(file) {
  if (!file) return { ok: false, error: '未选择文件' };
  if (file.size > MAX_IMAGE_BYTES) {
    return { ok: false, error: `图片「${file.name || '未命名'}」超过单图 10 MiB 上限` };
  }
  let buf;
  try {
    buf = await file.arrayBuffer();
  } catch {
    return { ok: false, error: '读取图片文件失败' };
  }
  const bytes = new Uint8Array(buf);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
    return { ok: false, error: '图片体积为空或超过 10 MiB 上限' };
  }
  const detectedMime = detectMagicMime(bytes);
  if (!detectedMime || !ALLOWED_MIMES.has(detectedMime)) {
    return { ok: false, error: '仅支持 PNG、JPEG、WebP 或 GIF 图片（文件头魔数校验未通过）' };
  }
  if (file.type && ALLOWED_MIMES.has(file.type) && file.type !== detectedMime) {
    return { ok: false, error: `图片声明类型 (${file.type}) 与文件头 (${detectedMime}) 不一致，已拒绝` };
  }
  if (file.type && !ALLOWED_MIMES.has(file.type)) {
    return { ok: false, error: `不支持的图片类型 (${file.type})，仅限 PNG/JPEG/WebP/GIF` };
  }
  return {
    ok: true,
    attachment: {
      clientId: generateUuid(),
      filename: sanitizeFilename(file.name, detectedMime),
      mime: detectedMime,
      bytes: bytes.byteLength,
      dataBase64: uint8ToBase64(bytes),
    },
  };
}

export function createThumbFallbackNode(att, heightPx) {
  const byteLen = att.bytes || decodedBase64Bytes(att.dataBase64);
  return h('div', {
    className: 'wf-thumb-fallback',
    style: heightPx && heightPx !== 52 ? { height: `${heightPx}px` } : {},
    title: `${att.filename}（页面策略限制预览，原图已保留用于提交）`,
  }, [
    svgIcon('image', heightPx && heightPx < 48 ? 13 : 15),
    h('span', { className: 'wf-thumb-size tabular' }, formatBytes(byteLen)),
  ]);
}

export function createAttachmentThumbNode(att, heightPx) {
  const hPx = heightPx || 52;
  if (att.missing) {
    return h('div', {
      className: 'wf-thumb-missing',
      style: hPx !== 52 ? { height: `${hPx}px` } : {},
    }, hPx < 48 ? '需重贴或移除' : '刷新后缺失，请重贴或移除');
  }
  if (att.previewBlocked) {
    return createThumbFallbackNode(att, hPx);
  }
  const img = h('img', {
    className: 'wf-thumb-img',
    style: hPx !== 52 ? { height: `${hPx}px` } : {},
    alt: att.filename,
  });
  img.addEventListener('error', () => {
    att.previewBlocked = true;
    const fallback = createThumbFallbackNode(att, hPx);
    if (img.parentNode) img.parentNode.replaceChild(fallback, img);
  }, { once: true });
  img.src = `data:${att.mime};base64,${att.dataBase64}`;
  return img;
}

function findPopupRect(targetEl) {
  if (!targetEl || targetEl.nodeType !== 1 || typeof targetEl.closest !== 'function') return null;
  let popup = null;
  try {
    popup = targetEl.closest('[popover]:popover-open, dialog[open], [role="dialog"], [role="menu"], [role="listbox"], [role="tooltip"]');
  } catch {
    popup = targetEl.closest('dialog[open], [role="dialog"], [role="menu"], [role="listbox"], [role="tooltip"]');
  }
  if (!popup) return null;
  const r = popup.getBoundingClientRect();
  return (r.width > 0 && r.height > 0) ? r : null;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function computeAvoidancePosition(popRect, targetRect, popupRect, anchorPoint) {
  const w = popRect.width;
  const hVal = popRect.height;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 12;
  const bottomLimit = Math.max(margin + hVal, vh - 74);

  const primary = popupRect || targetRect;
  if (!primary) {
    const pt = anchorPoint || { x: vw / 2, y: Math.min(220, vh * 0.3) };
    const left = clamp(pt.x - w / 2, margin, Math.max(margin, vw - w - margin));
    const top = clamp(pt.y + 8, margin, Math.max(margin, bottomLimit - hVal));
    return { left: Math.round(left), top: Math.round(top) };
  }

  const slots = [
    [primary.left - w - 16, primary.top],
    [primary.right + 16, primary.top],
    [primary.left, primary.bottom + 14],
    [primary.left, primary.top - hVal - 14],
    [margin, margin],
    [vw - w - margin, bottomLimit - hVal],
  ];
  if (!popupRect) {
    slots.unshift(slots.splice(2, 1)[0]);
  }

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
    const score = (2 * overlapArea(x, y, primary)) + overlapArea(x, y, targetRect);
    if (!best || score < best.score) {
      best = { left: Math.round(x), top: Math.round(y), score };
    }
  }
  return { left: best.left, top: best.top };
}

function attachmentIdsSig(list) {
  return (list || []).map((a) => `${a.clientId}:${a.missing ? 1 : 0}`).join('|');
}

function tweaksSig(tweaks, textOverride) {
  return JSON.stringify({
    s: (tweaks || []).map((t) => [t.property, t.value]),
    t: textOverride ? textOverride.value : null,
  });
}

const FONT_WEIGHT_OPTIONS = [
  ['300', '300 细'],
  ['400', '400 常规'],
  ['500', '500 中等'],
  ['600', '600 半粗'],
  ['700', '700 加粗'],
  ['800', '800 特粗'],
];

const TEXT_ALIGN_OPTIONS = [
  ['left', '左对齐'],
  ['center', '居中'],
  ['right', '右对齐'],
  ['justify', '两端对齐'],
  ['start', '起始'],
  ['end', '末尾'],
];

export function createComposerController(ctx) {
  const {
    shadow,
    dragShieldEl,
    stylePreviewMgr,
    onSave,
    onDelete,
    onOpen,
    onClose,
    onDirtyChange,
    onShowHover,
    onHideHover,
    onStartMove,
    getExistingBatchImageStats,
    onToast,
  } = ctx;

  const composerRoot = h('div');
  shadow.appendChild(composerRoot);
  let composer = null;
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

  function getComposer() {
    return composer;
  }

  function initTweakContext(target, targetEl, initialTweaks, initialTextOverride, editId = null) {
    if (!target || target.kind !== 'element') {
      return {
        supported: false,
        disabledReason: null,
        baseline: null,
        draftStyles: {},
        draftText: null,
        invalidProps: {},
        ghostRect: null,
      };
    }
    if (target.precision === 'region-fallback') {
      return {
        supported: false,
        disabledReason: '跨源框架、画布或封闭组件不支持直接调样式/改字，可用框选批注。',
        baseline: null,
        draftStyles: {},
        draftText: null,
        invalidProps: {},
        ghostRect: null,
      };
    }
    if (!targetEl || !targetEl.isConnected) {
      return {
        supported: false,
        disabledReason: '当前未关联实时 DOM 元素，无法实时预览样式/改字。',
        baseline: null,
        draftStyles: {},
        draftText: null,
        invalidProps: {},
        ghostRect: null,
      };
    }
    const capability = stylePreviewMgr
      ? stylePreviewMgr.canPreviewStylesForElement(targetEl)
      : { ok: false, reason: '样式预览不可用' };
    if (!capability.ok) {
      return {
        supported: false,
        disabledReason: capability.reason,
        baseline: null,
        draftStyles: {},
        draftText: null,
        invalidProps: {},
        ghostRect: null,
      };
    }

    const base = readElementStyleBaseline(targetEl);
    if (!base) {
      return {
        supported: false,
        disabledReason: '无法读取当前元素计算样式。',
        baseline: null,
        draftStyles: {},
        draftText: null,
        invalidProps: {},
        ghostRect: null,
      };
    }

    // Reconstruct true original baseline if editing an annotation whose preview is already active.
    const baselineStyles = { ...base.styles };
    const draftStyles = {};
    for (const tw of (initialTweaks || [])) {
      if (tw && tw.property) {
        baselineStyles[tw.property] = tw.original;
        draftStyles[tw.property] = tw.value;
      }
    }
    let originalText = base.originalText;
    let draftText = base.originalText;
    let textEditable = base.textEditable;
    let textNode = base.textNode;
    if (initialTextOverride && base.textNode) {
      originalText = initialTextOverride.original;
      draftText = initialTextOverride.value;
      textEditable = true;
    }

    const existingSaved = editId && stylePreviewMgr ? stylePreviewMgr.getSavedEntry(editId) : null;
    const baseDisplay = String(baselineStyles.display || '').trim().toLowerCase();
    const gapDisabled = !(baseDisplay.includes('flex') || baseDisplay.includes('grid'));

    return {
      supported: true,
      disabledReason: null,
      baseline: {
        styles: baselineStyles,
        gapDisabled,
        textEditable,
        textNode,
        originalText,
      },
      draftStyles,
      draftText,
      invalidProps: {},
      ghostRect: captureGhostRect(targetEl) || (existingSaved && existingSaved.ghostRect) || null,
    };
  }

  function getNetTweaks() {
    if (!composer) {
      return { styleTweaks: [], textOverride: null };
    }
    if (!composer.tweak || !composer.tweak.supported || !composer.tweak.baseline) {
      return {
        styleTweaks: (composer.initialStyleTweaks || []).map((t) => ({ ...t })),
        textOverride: composer.initialTextOverride ? { ...composer.initialTextOverride } : null,
      };
    }
    const styleTweaks = computeNetStyleTweaks(composer.tweak.baseline.styles, composer.tweak.draftStyles);
    const textOverride = composer.tweak.baseline.textEditable
      ? computeNetTextOverride(composer.tweak.baseline.originalText, composer.tweak.draftText)
      : (composer.initialTextOverride ? { ...composer.initialTextOverride } : null);
    return { styleTweaks, textOverride };
  }

  function hasInvalidTweakFields() {
    return Boolean(composer && composer.tweak && Object.keys(composer.tweak.invalidProps || {}).length > 0);
  }

  function syncLivePreview() {
    if (!composer || !stylePreviewMgr || !composer.tweak || !composer.tweak.supported) return;
    const { styleTweaks, textOverride } = getNetTweaks();
    const isHiding = styleTweaks.some((t) => t.property === 'display' && t.value === 'none');
    if (isHiding && !composer.tweak.ghostRect && composer.targetEl) {
      composer.tweak.ghostRect = captureGhostRect(composer.targetEl);
    }
    stylePreviewMgr.setDraftPreview({
      editId: composer.editId,
      el: composer.targetEl,
      styleTweaks,
      textOverride,
      textNode: composer.tweak.baseline.textNode,
      ghostRect: composer.tweak.ghostRect,
      label: describeTargetShort(composer.target),
    });
  }

  function isDirty() {
    if (!composer) return false;
    const { styleTweaks, textOverride } = getNetTweaks();
    const curTweakSig = tweaksSig(styleTweaks, textOverride);
    if (composer.editId) {
      if (composer.comment !== composer.initialComment) return true;
      if (attachmentIdsSig(composer.attachments) !== composer.initialAttSig) return true;
      if (composer.target && composer.initialDepthAdjusted !== (composer.target.depthAdjusted || 0)) return true;
      if (curTweakSig !== composer.initialTweakSig) return true;
      return false;
    }
    return Boolean(
      composer.comment.trim()
      || composer.attachments.length > 0
      || styleTweaks.length > 0
      || textOverride !== null
      || hasInvalidTweakFields(),
    );
  }

  function notifyDirty() {
    const dirty = isDirty();
    if (dirty !== lastReportedDirty) {
      lastReportedDirty = dirty;
      if (onDirtyChange) onDirtyChange(dirty, Boolean(composer));
    } else if (!composer && onDirtyChange) {
      onDirtyChange(false, false);
    }
  }

  function cleanupDrag() {
    if (activeDragCleanup) {
      activeDragCleanup();
      activeDragCleanup = null;
    }
  }

  function open(opts) {
    if (onOpen) onOpen();
    cancelPendingFocus();
    cleanupDrag();
    if (stylePreviewMgr) stylePreviewMgr.clearDraftPreview();
    inlineError = null;
    const initialComment = opts.comment || '';
    const initialAttachments = (opts.attachments || []).map((a) => ({ ...a }));
    const initialStyleTweaks = Array.isArray(opts.styleTweaks) ? opts.styleTweaks.map((t) => ({ ...t })) : [];
    const initialTextOverride = opts.textOverride ? { ...opts.textOverride } : null;
    const tweakCtx = initTweakContext(opts.target, opts.targetEl || null, initialStyleTweaks, initialTextOverride, opts.editId || null);

    composer = {
      editId: opts.editId || null,
      candidateId: opts.candidateId || null,
      target: opts.target,
      targetEl: opts.targetEl || null,
      elStack: opts.elStack ? opts.elStack.slice() : (opts.targetEl ? [opts.targetEl] : []),
      point: opts.point || (opts.target && opts.target.point) || null,
      anchorPoint: opts.anchorPoint || { x: window.innerWidth / 2, y: 200 },
      pos: null,
      comment: initialComment,
      attachments: initialAttachments,
      initialComment,
      initialAttSig: attachmentIdsSig(initialAttachments),
      initialDepthAdjusted: (opts.target && opts.target.depthAdjusted) || 0,
      initialStyleTweaks,
      initialTextOverride,
      initialTweakSig: tweaksSig(initialStyleTweaks, initialTextOverride),
      tweaksExpanded: false, // Spec §4 #14: 「调样式 / 改字」 defaults collapsed!
      tweak: tweakCtx,
    };
    if (composer.targetEl && onShowHover) onShowHover(composer.targetEl);
    render();
    notifyDirty();
    if (opts.autoFocus !== false) {
      const openedComposer = composer;
      focusRaf = requestAnimationFrame(() => {
        focusRaf = 0;
        if (composer !== openedComposer) return;
        const ta = composerRoot.querySelector('textarea');
        if (ta) ta.focus({ preventScroll: true });
      });
    }
  }

  function focusInput() {
    const ta = composerRoot.querySelector('textarea');
    if (ta) ta.focus({ preventScroll: true });
  }

  function close() {
    cancelPendingFocus();
    cleanupDrag();
    if (!composer) return;
    if (stylePreviewMgr) stylePreviewMgr.clearDraftPreview();
    composer = null;
    inlineError = null;
    composerRoot.textContent = '';
    if (onHideHover) onHideHover();
    lastReportedDirty = false;
    if (onDirtyChange) onDirtyChange(false, false);
    if (onClose) onClose();
  }

  function restoreDraftDisplay({ syncBaseline = false } = {}) {
    if (!composer) return false;
    if (composer.tweak && composer.tweak.supported) {
      delete composer.tweak.draftStyles.display;
      delete composer.tweak.invalidProps.display;
    }
    if (syncBaseline) {
      composer.initialStyleTweaks = (composer.initialStyleTweaks || []).filter((t) => !(t.property === 'display' && t.value === 'none'));
      composer.initialTweakSig = tweaksSig(composer.initialStyleTweaks, composer.initialTextOverride);
    }
    syncLivePreview();
    render();
    notifyDirty();
    if (!syncBaseline && onToast) onToast('已恢复显示');
    return true;
  }

  function detachDeletedHiddenRecord() {
    if (!composer) return false;
    if (composer.tweak && composer.tweak.supported) {
      delete composer.tweak.draftStyles.display;
      delete composer.tweak.invalidProps.display;
    }
    composer.editId = null;
    composer.initialComment = '';
    composer.initialAttSig = '';
    composer.initialDepthAdjusted = (composer.target && composer.target.depthAdjusted) || 0;
    composer.initialStyleTweaks = [];
    composer.initialTextOverride = null;
    composer.initialTweakSig = tweaksSig([], null);
    syncLivePreview();
    render();
    notifyDirty();
    return true;
  }

  function switchTargetElement(nextEl, pushToStack) {
    if (!composer || !nextEl) return;
    if (stylePreviewMgr) {
      const ownerId = stylePreviewMgr.getOwnerAnnotationId(nextEl);
      if (ownerId && ownerId !== composer.editId) {
        onToast('该元素已有样式/改字微调，请从批注清单编辑对应条目');
        return;
      }
      stylePreviewMgr.clearDraftPreview();
    }
    if (pushToStack) composer.elStack.push(nextEl);
    composer.targetEl = nextEl;
    composer.target = snapshotElement(nextEl, composer.point, composer.elStack.length - 1);
    composer.tweak = initTweakContext(composer.target, nextEl, [], null);
    if (onShowHover) onShowHover(nextEl);
    render();
    notifyDirty();
  }

  function stepParent() {
    if (!composer || !composer.targetEl) return;
    const { styleTweaks, textOverride } = getNetTweaks();
    if (styleTweaks.length > 0 || textOverride !== null) {
      onToast('请先还原当前样式/改字微调再切换目标层级');
      return;
    }
    const parent = composer.targetEl.parentElement;
    if (!parent || parent === document.documentElement) {
      onToast('已到达页面最顶层元素');
      return;
    }
    switchTargetElement(parent, true);
  }

  function stepChild() {
    if (!composer || composer.elStack.length <= 1) return;
    const { styleTweaks, textOverride } = getNetTweaks();
    if (styleTweaks.length > 0 || textOverride !== null) {
      onToast('请先还原当前样式/改字微调再切换目标层级');
      return;
    }
    composer.elStack.pop();
    const child = composer.elStack[composer.elStack.length - 1];
    switchTargetElement(child, false);
  }

  function handleStartMoveClick() {
    if (!composer || !onStartMove || !composer.targetEl || !composer.target || composer.target.precision !== 'element') return;
    const { styleTweaks, textOverride } = getNetTweaks();
    const hadTweaks = styleTweaks.length > 0 || textOverride !== null;
    const sourceEl = composer.targetEl;
    const sourceSnapshot = composer.target;
    const existingComment = composer.comment;
    const existingAttachments = composer.attachments.map((a) => ({ ...a }));
    // Mutual exclusion: revert any unsaved style/text preview before entering move-pick-dest.
    if (stylePreviewMgr) stylePreviewMgr.clearDraftPreview();
    cancelPendingFocus();
    cleanupDrag();
    composer = null;
    inlineError = null;
    composerRoot.textContent = '';
    if (onHideHover) onHideHover();
    lastReportedDirty = false;
    if (onDirtyChange) onDirtyChange(false, false);
    if (hadTweaks && onToast) {
      onToast('样式/改字微调与移动意图互斥，已先撤回未保存样式预览，请选择移动落点');
    }
    onStartMove({ sourceEl, sourceSnapshot, comment: existingComment, attachments: existingAttachments });
  }

  async function addFiles(fileList) {
    if (!composer || !fileList || fileList.length === 0) return;
    inlineError = null;
    const stats = getExistingBatchImageStats(composer.editId);
    let curCount = stats.imageCount + composer.attachments.filter((a) => !a.missing).length;
    let curEstimatedBytes = stats.estimatedBytes + composer.attachments.reduce((acc, a) => acc + (a.dataBase64 ? a.dataBase64.length + 120 : 0), 0);

    for (const file of Array.from(fileList)) {
      if (curCount >= MAX_BATCH_IMAGES) {
        inlineError = `单批最多附加 ${MAX_BATCH_IMAGES} 张图片，已跳过超出部分`;
        break;
      }
      const res = await processImageFile(file);
      if (!res.ok) {
        inlineError = res.error;
        continue;
      }
      const nextBytes = curEstimatedBytes + res.attachment.dataBase64.length + 160;
      if (nextBytes > MAX_PAYLOAD_BYTES) {
        inlineError = '预估总请求体将超过 32 MiB 上限，请减少图片数量或压缩图片体积';
        break;
      }
      composer.attachments.push(res.attachment);
      curCount += 1;
      curEstimatedBytes = nextBytes;
    }
    render();
    notifyDirty();
  }

  function submit() {
    if (!composer) return;
    const trimmed = composer.comment.trim();
    const validAtts = composer.attachments.filter((a) => !a.missing && a.dataBase64);
    const missingAtts = composer.attachments.filter((a) => a.missing);
    if (missingAtts.length > 0) {
      inlineError = '存在刷新后丢失的图片占位，请先移除或重新粘贴后再保存';
      render();
      return;
    }
    if (hasInvalidTweakFields()) {
      inlineError = '存在格式无效的样式输入，请修正标红项或点击单项还原';
      render();
      return;
    }
    const { styleTweaks, textOverride } = getNetTweaks();
    const hasChanges = styleTweaks.length > 0 || textOverride !== null;
    if (!trimmed && validAtts.length === 0 && !hasChanges) {
      inlineError = '请输入批注内容、附加图片，或调整至少一项样式/改字';
      render();
      return;
    }
    const payload = {
      editId: composer.editId,
      candidateId: composer.candidateId,
      target: composer.target,
      targetEl: composer.targetEl,
      comment: trimmed || (hasChanges ? '' : '（仅附截图说明）'),
      attachments: validAtts.map((a) => ({
        clientId: a.clientId,
        filename: a.filename,
        mime: a.mime,
        bytes: a.bytes,
        dataBase64: a.dataBase64,
      })),
      ...(styleTweaks.length > 0 ? { styleTweaks } : {}),
      ...(textOverride ? { textOverride } : {}),
      textNode: composer.tweak && composer.tweak.baseline ? composer.tweak.baseline.textNode : null,
      ghostRect: composer.tweak ? composer.tweak.ghostRect : null,
    };
    cancelPendingFocus();
    cleanupDrag();
    composer = null;
    inlineError = null;
    composerRoot.textContent = '';
    if (onHideHover) onHideHover();
    lastReportedDirty = false;
    if (onDirtyChange) onDirtyChange(false, false);
    onSave(payload);
  }

  function updateStyleField(prop, rawValue, { rerender = false } = {}) {
    if (!composer || !composer.tweak || !composer.tweak.supported) return;
    const baseVal = composer.tweak.baseline.styles[prop];
    const trimmed = String(rawValue || '').trim();
    if (!trimmed) {
      delete composer.tweak.draftStyles[prop];
      delete composer.tweak.invalidProps[prop];
    } else if (prop === 'display') {
      if (trimmed === 'none') {
        if (!composer.tweak.ghostRect && composer.targetEl) {
          composer.tweak.ghostRect = captureGhostRect(composer.targetEl);
        }
        composer.tweak.draftStyles.display = 'none';
      } else {
        delete composer.tweak.draftStyles.display;
      }
      delete composer.tweak.invalidProps.display;
    } else {
      const valid = validateStyleValue(prop, trimmed);
      if (valid === null) {
        composer.tweak.draftStyles[prop] = rawValue;
        composer.tweak.invalidProps[prop] = `${STYLE_PROP_LABELS[prop]}格式无效`;
        notifyDirty();
        if (rerender) render();
        return;
      }
      delete composer.tweak.invalidProps[prop];
      if (normalizeStyleCompare(prop, trimmed) === normalizeStyleCompare(prop, baseVal)) {
        delete composer.tweak.draftStyles[prop];
      } else {
        composer.tweak.draftStyles[prop] = trimmed;
      }
    }
    syncLivePreview();
    notifyDirty();
    if (rerender) render();
  }

  function updateTextField(nextVal) {
    if (!composer || !composer.tweak || !composer.tweak.supported || !composer.tweak.baseline.textEditable) return;
    if ([...nextVal].length > MAX_TEXT_OVERRIDE_LEN) {
      composer.tweak.invalidProps.text = `文案最多 ${MAX_TEXT_OVERRIDE_LEN} 字`;
      composer.tweak.draftText = nextVal;
      notifyDirty();
      return;
    }
    delete composer.tweak.invalidProps.text;
    composer.tweak.draftText = nextVal;
    syncLivePreview();
    notifyDirty();
  }

  function resetSingleTweak(prop) {
    if (!composer || !composer.tweak || !composer.tweak.supported) return;
    if (prop === 'text') {
      composer.tweak.draftText = composer.tweak.baseline.originalText;
      delete composer.tweak.invalidProps.text;
    } else {
      delete composer.tweak.draftStyles[prop];
      delete composer.tweak.invalidProps[prop];
    }
    syncLivePreview();
    render();
    notifyDirty();
  }

  function resetAllTweaks() {
    if (!composer || !composer.tweak || !composer.tweak.supported) return;
    composer.tweak.draftStyles = {};
    composer.tweak.draftText = composer.tweak.baseline.originalText;
    composer.tweak.invalidProps = {};
    syncLivePreview();
    render();
    notifyDirty();
  }

  function buildTweakPanel() {
    if (!composer || !composer.tweaksExpanded || !composer.tweak || !composer.tweak.supported) return null;
    const base = composer.tweak.baseline;
    const { styleTweaks, textOverride } = getNetTweaks();
    const editableTweakCount = styleTweaks.length + (base.textEditable && textOverride ? 1 : 0);
    const hasAnyInvalid = hasInvalidTweakFields();

    const makeTextField = (prop, { placeholder = '', disabled = false, title = '' } = {}) => {
      const hasDraft = Object.prototype.hasOwnProperty.call(composer.tweak.draftStyles, prop);
      const val = hasDraft ? composer.tweak.draftStyles[prop] : (base.styles[prop] || '');
      const isInvalid = Boolean(composer.tweak.invalidProps[prop]);
      const isChanged = !isInvalid && styleTweaks.some((t) => t.property === prop);
      const undoBtn = h('button', {
        type: 'button',
        className: 'wf-tweak-undo',
        hidden: !isChanged && !isInvalid,
        dataset: { wfTweakUndo: prop },
        title: `还原${STYLE_PROP_LABELS[prop]}`,
        'aria-label': `还原${STYLE_PROP_LABELS[prop]}`,
        onClick: () => resetSingleTweak(prop),
      }, svgIcon('undo', 11));
      const fieldWrap = h('div', { className: `wf-tweak-field${isChanged ? ' is-changed' : ''}` });
      const inp = h('input', {
        type: 'text',
        className: 'wf-tweak-input mono',
        dataset: { wfTweakInput: prop },
        'aria-label': STYLE_PROP_LABELS[prop],
        'aria-invalid': String(isInvalid),
        placeholder,
        title,
        disabled,
        value: val,
        onInput: (e) => {
          updateStyleField(prop, e.target.value, { rerender: false });
          const nextInvalid = Boolean(composer && composer.tweak.invalidProps[prop]);
          const nextChanged = !nextInvalid && getNetTweaks().styleTweaks.some((t) => t.property === prop);
          inp.setAttribute('aria-invalid', String(nextInvalid));
          fieldWrap.classList.toggle('is-changed', nextChanged);
          undoBtn.hidden = !nextChanged && !nextInvalid;
          refreshTweakBadge();
        },
      });
      fieldWrap.appendChild(h('div', { className: 'wf-tweak-field-head' }, [
        h('span', null, STYLE_PROP_LABELS[prop]),
        undoBtn,
      ]));
      fieldWrap.appendChild(inp);
      return fieldWrap;
    };

    const makeSelectField = (prop, options) => {
      const hasDraft = Object.prototype.hasOwnProperty.call(composer.tweak.draftStyles, prop);
      const baseVal = base.styles[prop] || options[0][0];
      const curVal = hasDraft ? composer.tweak.draftStyles[prop] : baseVal;
      const isChanged = styleTweaks.some((t) => t.property === prop);
      const allOpts = options.slice();
      if (!allOpts.some(([v]) => v === baseVal)) {
        allOpts.unshift([baseVal, `原始 (${baseVal})`]);
      }
      const undoBtn = h('button', {
        type: 'button',
        className: 'wf-tweak-undo',
        hidden: !isChanged,
        dataset: { wfTweakUndo: prop },
        title: `还原${STYLE_PROP_LABELS[prop]}`,
        'aria-label': `还原${STYLE_PROP_LABELS[prop]}`,
        onClick: () => resetSingleTweak(prop),
      }, svgIcon('undo', 11));
      const fieldWrap = h('div', { className: `wf-tweak-field${isChanged ? ' is-changed' : ''}` });
      const sel = h('select', {
        className: 'wf-tweak-select',
        dataset: { wfTweakInput: prop },
        'aria-label': STYLE_PROP_LABELS[prop],
        onChange: (e) => {
          updateStyleField(prop, e.target.value, { rerender: false });
          const nextChanged = getNetTweaks().styleTweaks.some((t) => t.property === prop);
          fieldWrap.classList.toggle('is-changed', nextChanged);
          undoBtn.hidden = !nextChanged;
          refreshTweakBadge();
        },
      }, allOpts.map(([v, label]) => {
        const opt = h('option', { value: v }, label);
        if (v === curVal) opt.selected = true;
        return opt;
      }));
      fieldWrap.appendChild(h('div', { className: 'wf-tweak-field-head' }, [
        h('span', null, STYLE_PROP_LABELS[prop]),
        undoBtn,
      ]));
      fieldWrap.appendChild(sel);
      return fieldWrap;
    };

    const makeColorField = (prop) => {
      const hasDraft = Object.prototype.hasOwnProperty.call(composer.tweak.draftStyles, prop);
      const val = hasDraft ? composer.tweak.draftStyles[prop] : (base.styles[prop] || 'transparent');
      const isInvalid = Boolean(composer.tweak.invalidProps[prop]);
      const isChanged = !isInvalid && styleTweaks.some((t) => t.property === prop);
      const undoBtn = h('button', {
        type: 'button',
        className: 'wf-tweak-undo',
        hidden: !isChanged && !isInvalid,
        dataset: { wfTweakUndo: prop },
        title: `还原${STYLE_PROP_LABELS[prop]}`,
        'aria-label': `还原${STYLE_PROP_LABELS[prop]}`,
        onClick: () => resetSingleTweak(prop),
      }, svgIcon('undo', 11));
      const fieldWrap = h('div', { className: `wf-tweak-field${isChanged ? ' is-changed' : ''}` });
      const picker = h('input', {
        type: 'color',
        className: 'wf-tweak-color-picker',
        'aria-label': `选取${STYLE_PROP_LABELS[prop]}`,
        value: colorToPickerHex(val),
      });
      const txt = h('input', {
        type: 'text',
        className: 'wf-tweak-input mono',
        dataset: { wfTweakInput: prop },
        'aria-label': STYLE_PROP_LABELS[prop],
        'aria-invalid': String(isInvalid),
        value: val,
      });
      const syncColorState = (raw) => {
        updateStyleField(prop, raw, { rerender: false });
        const nextInvalid = Boolean(composer && composer.tweak.invalidProps[prop]);
        const nextChanged = !nextInvalid && getNetTweaks().styleTweaks.some((t) => t.property === prop);
        txt.setAttribute('aria-invalid', String(nextInvalid));
        fieldWrap.classList.toggle('is-changed', nextChanged);
        undoBtn.hidden = !nextChanged && !nextInvalid;
        if (!nextInvalid) picker.value = colorToPickerHex(raw);
        refreshTweakBadge();
      };
      picker.addEventListener('input', (e) => {
        txt.value = e.target.value;
        syncColorState(e.target.value);
      });
      txt.addEventListener('input', (e) => {
        syncColorState(e.target.value);
      });
      fieldWrap.appendChild(h('div', { className: 'wf-tweak-field-head' }, [
        h('span', null, STYLE_PROP_LABELS[prop]),
        undoBtn,
      ]));
      fieldWrap.appendChild(h('div', { className: 'wf-tweak-color-wrap' }, [picker, txt]));
      return fieldWrap;
    };

    const isHiddenChecked = composer.tweak.draftStyles.display === 'none';
    const hiddenRow = h('div', { className: `wf-tweak-switch-row${isHiddenChecked ? ' is-changed' : ''}` }, [
      h('label', { className: 'wf-tweak-switch-label' }, [
        h('input', {
          type: 'checkbox',
          role: 'switch',
          dataset: { wfTweakInput: 'display' },
          checked: isHiddenChecked,
          onChange: (e) => {
            updateStyleField('display', e.target.checked ? 'none' : '', { rerender: true });
          },
        }),
        '临时隐藏此元素（原位保留虚线恢复占位）',
      ]),
      isHiddenChecked ? h('button', {
        type: 'button',
        className: 'wf-tweak-undo',
        dataset: { wfTweakUndo: 'display' },
        title: '恢复显示',
        'aria-label': '恢复显示',
        onClick: () => resetSingleTweak('display'),
      }, svgIcon('undo', 11)) : null,
    ]);

    const textChanged = Boolean(base.textEditable && textOverride);
    const textInvalid = Boolean(composer.tweak.invalidProps.text);
    const textUndoBtn = h('button', {
      type: 'button',
      className: 'wf-tweak-undo',
      hidden: !base.textEditable || (!textChanged && !textInvalid),
      dataset: { wfTweakUndo: 'text' },
      title: '还原原文本',
      'aria-label': '还原原文本',
      onClick: () => resetSingleTweak('text'),
    }, svgIcon('undo', 11));
    const textFieldWrap = h('div', { className: `wf-tweak-field${textChanged ? ' is-changed' : ''}` });
    const textInp = h('input', {
      type: 'text',
      className: 'wf-tweak-input',
      dataset: { wfTweakInput: 'text' },
      'aria-label': '改字预览',
      'aria-invalid': String(textInvalid),
      disabled: !base.textEditable,
      placeholder: base.textEditable ? '修改文案实时预览...' : '含子元素或非单文本节点，不可直接改字',
      value: base.textEditable ? (composer.tweak.draftText || '') : '',
      onInput: (e) => {
        updateTextField(e.target.value);
        const nextInvalid = Boolean(composer && composer.tweak.invalidProps.text);
        const nextChanged = !nextInvalid && Boolean(getNetTweaks().textOverride);
        textInp.setAttribute('aria-invalid', String(nextInvalid));
        textFieldWrap.classList.toggle('is-changed', nextChanged);
        textUndoBtn.hidden = !nextChanged && !nextInvalid;
        refreshTweakBadge();
      },
    });
    textFieldWrap.appendChild(h('div', { className: 'wf-tweak-field-head' }, [
      h('span', null, '改字预览（单文本叶子）'),
      textUndoBtn,
    ]));
    textFieldWrap.appendChild(textInp);

    return h('section', { className: 'wf-tweak-panel', dataset: { wfTweakPanel: '1' } }, [
      h('div', { className: 'wf-tweak-group-head' }, [
        h('span', null, '外观与排版'),
        h('button', {
          type: 'button',
          className: 'wf-mini-btn',
          dataset: { wfTweakResetAll: '1' },
          disabled: editableTweakCount === 0 && !hasAnyInvalid,
          onClick: resetAllTweaks,
        }, [svgIcon('undo', 11), '还原全部']),
      ]),
      h('div', { className: 'wf-tweak-grid' }, [
        makeTextField('fontSize', { placeholder: '14px' }),
        makeSelectField('fontWeight', FONT_WEIGHT_OPTIONS),
        makeSelectField('textAlign', TEXT_ALIGN_OPTIONS),
      ]),
      h('div', { className: 'wf-tweak-grid is-2col' }, [
        makeColorField('color'),
        makeColorField('backgroundColor'),
      ]),
      h('div', { className: 'wf-tweak-group-head' }, [
        h('span', null, '间距与尺寸'),
        h('span', { style: { fontWeight: '400', color: '#71717a' } }, '支持 px / rem / em / %'),
      ]),
      h('div', { className: 'wf-tweak-grid' }, [
        makeTextField('padding', { placeholder: '8px 12px' }),
        makeTextField('margin', { placeholder: '0' }),
        makeTextField('gap', {
          placeholder: base.gapDisabled ? '仅 flex/grid' : '8px',
          disabled: base.gapDisabled,
          title: base.gapDisabled ? '仅弹性或网格布局容器可调 gap' : '',
        }),
        makeTextField('borderRadius', { placeholder: '8px' }),
        makeTextField('width', { placeholder: 'auto' }),
        makeTextField('height', { placeholder: 'auto' }),
      ]),
      h('div', { className: 'wf-tweak-group-head' }, h('span', null, '隐藏与改字')),
      hiddenRow,
      textFieldWrap,
    ]);
  }

  function refreshTweakBadge() {
    if (!composer) return;
    const { styleTweaks, textOverride } = getNetTweaks();
    const count = styleTweaks.length + (textOverride ? 1 : 0);
    const editableCount = styleTweaks.length + (composer.tweak && composer.tweak.baseline && composer.tweak.baseline.textEditable && textOverride ? 1 : 0);
    const toggleBtn = composerRoot.querySelector('[data-wf-tweak-toggle="1"]');
    if (toggleBtn) {
      const badge = toggleBtn.querySelector('[data-wf-tweak-badge="1"]');
      if (badge) badge.textContent = count > 0 ? ` · ${count}` : '';
    }
    const resetAllBtn = composerRoot.querySelector('[data-wf-tweak-reset-all="1"]');
    if (resetAllBtn) {
      resetAllBtn.disabled = editableCount === 0 && !hasInvalidTweakFields();
    }
    const ta = composerRoot.querySelector('textarea');
    if (ta) {
      ta.placeholder = count > 0
        ? '已调整样式/改字，备注可选（可直接保存）...'
        : '写下问题或修改建议（⌘/Ctrl+Enter 保存，Enter 换行，支持 ⌘V 粘贴截图）...';
    }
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
        if (composer) composer.pos = { left: Math.round(left), top: Math.round(top) };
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
    composerRoot.textContent = '';
    if (!composer) return;

    const { styleTweaks, textOverride } = getNetTweaks();
    const tweakCount = styleTweaks.length + (textOverride ? 1 : 0);

    const fileInput = h('input', {
      type: 'file',
      accept: 'image/png,image/jpeg,image/webp,image/gif',
      multiple: true,
      hidden: true,
      onChange: (e) => {
        addFiles(e.target.files);
        e.target.value = '';
      },
    });

    const ta = h('textarea', {
      className: 'wf-textarea',
      placeholder: tweakCount > 0
        ? '已调整样式/改字，备注可选（可直接保存）...'
        : '写下问题或修改建议（⌘/Ctrl+Enter 保存，Enter 换行，支持 ⌘V 粘贴截图）...',
      value: composer.comment,
      onInput: (e) => {
        composer.comment = e.target.value;
        notifyDirty();
        if (inlineError) {
          inlineError = null;
          const errNode = composerRoot.querySelector('.wf-inline-error');
          if (errNode) errNode.remove();
        }
      },
      onPaste: (e) => {
        const items = e.clipboardData && e.clipboardData.items ? Array.from(e.clipboardData.items) : [];
        const imgFiles = items.filter((it) => it.kind === 'file' && it.type.startsWith('image/')).map((it) => it.getAsFile()).filter(Boolean);
        if (imgFiles.length > 0) {
          e.preventDefault();
          addFiles(imgFiles);
        }
      },
      onKeydown: (e) => {
        if (isImeEvent(e)) return;
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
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

    const target = composer.target;
    const isElement = target && target.kind === 'element';
    const isFallback = target && target.precision === 'region-fallback';
    const showParentBar = isElement && composer.targetEl;
    const canStartMove = Boolean(onStartMove && isElement && !isFallback && composer.targetEl && composer.targetEl.isConnected);

    const headEl = h('div', {
      className: 'wf-comp-head is-draggable',
      dataset: { wfComposerDrag: '1' },
      title: '拖动移位',
    }, [
      h('div', { className: 'wf-comp-target' }, [
        h('span', { className: 'wf-comp-grip', 'aria-hidden': 'true' }, svgIcon('grip', 13)),
        h('span', { className: 'wf-kind-pill' }, kindLabel(target.kind)),
        isFallback ? h('span', { className: 'wf-fallback-pill', title: '跨源 iframe / 画布 / 封闭组件降级为区域坐标定位' }, '区域降级') : null,
        h('span', { className: 'wf-selector-text', title: describeTargetShort(target) }, describeTargetShort(target)),
      ]),
      h('button', {
        type: 'button',
        className: 'wf-icon-btn',
        'aria-label': '关闭批注编辑器',
        onClick: close,
      }, svgIcon('close', 14)),
    ]);

    const tweakBar = isElement ? h('div', { className: 'wf-tweak-bar' }, [
      h('button', {
        type: 'button',
        className: 'wf-tweak-toggle',
        dataset: { wfTweakToggle: '1' },
        'aria-expanded': String(Boolean(composer.tweaksExpanded && composer.tweak.supported)),
        disabled: !composer.tweak.supported,
        onClick: () => {
          if (!composer.tweak.supported) return;
          composer.tweaksExpanded = !composer.tweaksExpanded;
          render();
        },
      }, [
        svgIcon('sliders', 12),
        '调样式 / 改字',
        h('span', { dataset: { wfTweakBadge: '1' } }, tweakCount > 0 ? ` · ${tweakCount}` : ''),
      ]),
      canStartMove ? h('button', {
        type: 'button',
        className: 'wf-mini-btn',
        dataset: { wfStartMove: '1' },
        title: '将该元素移到别处（零改写 DOM 树，仅记录移动意图）',
        onClick: handleStartMoveClick,
      }, [svgIcon('move', 11), '移到别处']) : null,
    ]) : null;

    const pop = h('section', {
      className: `wf-card wf-composer-popover${composer.tweaksExpanded && composer.tweak.supported ? ' is-tweaks-open' : ''}`,
      role: 'dialog',
      'aria-label': composer.editId ? '编辑批注' : '新建批注',
      onPointerdown: (e) => e.stopPropagation(),
      onMousedown: (e) => e.stopPropagation(),
      onClick: (e) => e.stopPropagation(),
    }, [
      headEl,

      showParentBar ? h('div', { className: 'wf-parent-bar' }, [
        h('span', { className: 'mono', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          `<${target.tag}>${target.depthAdjusted > 0 ? ` (上移 ${target.depthAdjusted} 层)` : ''}`),
        h('div', { className: 'wf-parent-btns' }, [
          h('button', {
            type: 'button',
            className: 'wf-mini-btn',
            disabled: !composer.targetEl.parentElement || composer.targetEl.parentElement === document.documentElement,
            onClick: stepParent,
          }, [svgIcon('up', 11), '选父级']),
          h('button', {
            type: 'button',
            className: 'wf-mini-btn',
            disabled: composer.elStack.length <= 1,
            onClick: stepChild,
          }, [svgIcon('down', 11), '回子级']),
        ]),
      ]) : null,

      tweakBar,

      isElement && !composer.tweak.supported && composer.tweak.disabledReason
        ? h('div', { className: 'wf-tweak-disabled-hint', dataset: { wfTweakDisabledHint: '1' } }, composer.tweak.disabledReason)
        : null,

      buildTweakPanel(),

      target.kind === 'text' && target.quote
        ? h('div', { className: 'wf-quote-box' }, `「${target.quote}」`)
        : null,

      ta,
      fileInput,

      h('div', { className: 'wf-attach-row' }, [
        h('button', {
          type: 'button',
          className: 'wf-mini-btn',
          onClick: () => fileInput.click(),
        }, [svgIcon('image', 12), '上传图片']),
        h('span', { className: 'wf-attach-hint' }, '⌘V 粘贴 · PNG/JPG/WebP/GIF ≤10MB'),
      ]),

      inlineError ? h('div', { className: 'wf-inline-error', role: 'alert' }, inlineError) : null,

      composer.attachments.length > 0 ? h('div', { className: 'wf-thumbs' }, composer.attachments.map((att, idx) =>
        h('div', { className: `wf-thumb-item${att.missing ? ' is-missing' : ''}` }, [
          createAttachmentThumbNode(att, 52),
          h('div', { className: 'wf-thumb-name', title: att.filename }, att.filename),
          h('button', {
            type: 'button',
            className: 'wf-thumb-del',
            'aria-label': `移除 ${att.filename}`,
            onClick: () => {
              composer.attachments.splice(idx, 1);
              render();
              notifyDirty();
            },
          }, '×'),
        ]),
      )) : null,

      h('div', { className: 'wf-comp-foot' }, [
        h('span', { style: { fontSize: '11px', color: '#71717a' } }, '⌘/Ctrl+Enter 保存 · Enter 换行'),
        h('div', { className: 'wf-row-gap' }, [
          composer.editId && onDelete ? h('button', {
            type: 'button',
            className: 'wf-btn wf-btn-danger',
            onClick: () => {
              const delId = composer.editId;
              const candId = composer.candidateId;
              close();
              onDelete(delId, candId);
            },
          }, '删除') : null,
          h('button', { type: 'button', className: 'wf-btn', onClick: close }, '取消'),
          h('button', {
            type: 'button',
            className: 'wf-btn wf-btn-accent',
            dataset: { wfSaveNote: '1' },
            onClick: submit,
          }, composer.editId ? '更新批注' : '保存批注'),
        ]),
      ]),
    ]);

    attachHeaderDrag(headEl, pop);
    composerRoot.appendChild(pop);

    const rect = pop.getBoundingClientRect();
    if (composer.pos) {
      const left = clamp(composer.pos.left, 8, Math.max(8, window.innerWidth - rect.width - 8));
      const top = clamp(composer.pos.top, 8, Math.max(8, window.innerHeight - rect.height - 8));
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
    } else {
      let targetRect = null;
      if (composer.targetEl && composer.targetEl.isConnected) {
        const r = composer.targetEl.getBoundingClientRect();
        if (r.width > 0 || r.height > 0) targetRect = r;
      }
      if (!targetRect && composer.tweak && composer.tweak.ghostRect) {
        const g = composer.tweak.ghostRect;
        const left = g.isFixed ? g.viewportLeft : (g.x - window.scrollX);
        const top = g.isFixed ? g.viewportTop : (g.y - window.scrollY);
        targetRect = { left, top, right: left + g.w, bottom: top + g.h, width: g.w, height: g.h };
      } else if (!targetRect && target && target.rect && (target.rect.w > 0 || target.rect.h > 0)) {
        targetRect = {
          left: target.rect.x,
          top: target.rect.y,
          right: target.rect.x + target.rect.w,
          bottom: target.rect.y + target.rect.h,
          width: target.rect.w,
          height: target.rect.h,
        };
      }
      const popupRect = findPopupRect(composer.targetEl);
      const pos = computeAvoidancePosition(rect, targetRect, popupRect, composer.anchorPoint);
      pop.style.left = `${pos.left}px`;
      pop.style.top = `${pos.top}px`;
    }
  }

  return { open, close, getComposer, isDirty, focusInput, render, restoreDraftDisplay, detachDeletedHiddenRecord };
}
