import {
  buildSelectorHint,
  extractSafeText,
  findContainerLabel,
  findSourceRef,
  findStableId,
  inferRole,
  isRegionFallbackElement,
} from './dom.mjs';
import { describeMoveShort } from './move-intent.mjs';

export function snapshotElement(el, point, depthAdjusted) {
  const r = el.getBoundingClientRect();
  const fallback = isRegionFallbackElement(el);
  return {
    kind: 'element',
    precision: fallback ? 'region-fallback' : 'element',
    tag: el.tagName.toLowerCase(),
    role: inferRole(el),
    text: extractSafeText(el, 120),
    containerLabel: findContainerLabel(el),
    sourceRef: findSourceRef(el),
    stableId: findStableId(el),
    selectorHint: buildSelectorHint(el),
    rect: {
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height),
    },
    point: {
      x: Math.round(point ? point.x : r.left + r.width / 2),
      y: Math.round(point ? point.y : r.top + r.height / 2),
    },
    depthAdjusted: depthAdjusted || 0,
  };
}

export function describeTargetShort(target) {
  if (!target) return '整页';
  if (target.kind === 'move') {
    return describeMoveShort(target);
  }
  if (target.kind === 'element') {
    const txt = target.text ? ` "${target.text.slice(0, 24)}${target.text.length > 24 ? '…' : ''}"` : '';
    return `${target.tag}${txt || (target.selectorHint ? ` · ${target.selectorHint}` : '')}`;
  }
  if (target.kind === 'text') {
    const q = target.quote || '';
    return `「${q.slice(0, 24)}${q.length > 24 ? '…' : ''}」`;
  }
  if (target.kind === 'area' && target.rect) {
    return `${target.rect.w}×${target.rect.h}px 区域`;
  }
  return '整页意见';
}
