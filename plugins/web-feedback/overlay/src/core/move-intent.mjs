export const MOVE_RELATIONS = ['before', 'after', 'inside', 'to-area'];

export const MOVE_RELATION_LABELS = {
  before: '放到前面',
  after: '放到后面',
  inside: '移入内部',
  'to-area': '移到此区域',
};

function isShadowIncludingDescendant(ancestor, node) {
  if (!ancestor || !node) return false;
  if (typeof ancestor.contains === 'function' && ancestor.contains(node)) return true;
  let cur = node;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (cur === ancestor) return true;
    if (cur.parentNode) {
      cur = cur.parentNode;
    } else if (cur.host) {
      cur = cur.host;
    } else if (typeof cur.getRootNode === 'function') {
      const root = cur.getRootNode();
      cur = (root && root !== cur && root.host) ? root.host : null;
    } else {
      cur = null;
    }
  }
  return false;
}

/**
 * Live DOM self/descendant cycle guard: prevents selecting self or moving an element inside its own subtree
 * (including across open Shadow DOM boundaries).
 */
export function isInvalidMovePair(sourceEl, destEl) {
  if (!sourceEl) {
    return { invalid: true, reason: '源元素不可用，请重新选择' };
  }
  if (!destEl) {
    return { invalid: false, reason: null };
  }
  if (sourceEl === destEl) {
    return { invalid: true, reason: '不能将元素移动到自身，请选择其他落点' };
  }
  if (isShadowIncludingDescendant(sourceEl, destEl)) {
    return { invalid: true, reason: '不能将元素移入自身的子节点内，请选择外部落点' };
  }
  return { invalid: false, reason: null };
}

export function computeMoveDelta(sourceRect, destRect) {
  const sx = sourceRect && Number.isFinite(sourceRect.x) ? sourceRect.x + (Number(sourceRect.w) || 0) / 2 : 0;
  const sy = sourceRect && Number.isFinite(sourceRect.y) ? sourceRect.y + (Number(sourceRect.h) || 0) / 2 : 0;
  const dxCenter = destRect && Number.isFinite(destRect.x) ? destRect.x + (Number(destRect.w) || 0) / 2 : sx;
  const dyCenter = destRect && Number.isFinite(destRect.y) ? destRect.y + (Number(destRect.h) || 0) / 2 : sy;
  return {
    dx: Math.round(dxCenter - sx),
    dy: Math.round(dyCenter - sy),
  };
}

export function buildMoveTarget({ sourceSnapshot, destSnapshot, relation }) {
  const delta = computeMoveDelta(sourceSnapshot && sourceSnapshot.rect, destSnapshot && destSnapshot.rect);
  if (destSnapshot && destSnapshot.kind === 'area') {
    return {
      kind: 'move',
      precision: 'element-to-area',
      source: sourceSnapshot,
      destination: destSnapshot,
      relation: 'to-area',
      delta,
    };
  }
  const rel = ['before', 'after', 'inside'].includes(relation) ? relation : 'before';
  return {
    kind: 'move',
    precision: 'element-to-element',
    source: sourceSnapshot,
    destination: destSnapshot,
    relation: rel,
    delta,
  };
}

function shortNodeLabel(snap) {
  if (!snap) return '目标';
  if (snap.kind === 'area' && snap.rect) return `${snap.rect.w}×${snap.rect.h}px 区域`;
  const text = snap.text ? ` "${snap.text.slice(0, 18)}${snap.text.length > 18 ? '…' : ''}"` : '';
  return `${snap.tag || 'element'}${text || (snap.selectorHint ? ` · ${snap.selectorHint}` : '')}`;
}

export function describeMoveShort(target) {
  if (!target || target.kind !== 'move') return '移动位置';
  const relLabel = MOVE_RELATION_LABELS[target.relation] || target.relation;
  return `${shortNodeLabel(target.source)} → ${shortNodeLabel(target.destination)}（${relLabel}）`;
}

/**
 * Computes curved dashed arrow SVG geometry connecting source box to destination box.
 * Input boxes use { left, top, width, height, right, bottom }.
 */
export function computeMoveCurveGeometry(a, b, relation) {
  if (!a || !b) return null;
  const aRight = a.right !== undefined ? a.right : a.left + a.width;
  const aBottom = a.bottom !== undefined ? a.bottom : a.top + a.height;
  const bRight = b.right !== undefined ? b.right : b.left + b.width;
  const bBottom = b.bottom !== undefined ? b.bottom : b.top + b.height;

  const horizontal = Math.abs(a.top - b.top) < Math.max(24, Math.min(a.height, b.height))
    && Math.abs(a.left - b.left) > 15;
  let startX = a.left + a.width / 2;
  let startY = a.top - 3;
  let endX = b.left + b.width / 2;
  let endY = b.top - 4;
  let guideLineD = '';

  if (relation === 'before' || relation === 'after') {
    const isAfter = relation === 'after';
    if (horizontal) {
      endX = isAfter ? bRight + 4 : b.left - 4;
      endY = b.top + b.height / 2;
      guideLineD = `M${Math.round(endX)} ${Math.round(b.top - 2)}V${Math.round(bBottom + 2)}`;
    } else {
      endY = isAfter ? bBottom + 4 : b.top - 4;
      guideLineD = `M${Math.round(b.left - 2)} ${Math.round(endY)}H${Math.round(bRight + 2)}`;
    }
  }

  let pathD;
  if (horizontal) {
    const arc = Math.max(8, Math.min(startY, endY) - Math.min(62, 30 + Math.abs(startX - endX) * 0.1));
    pathD = `M${Math.round(startX)} ${Math.round(startY)} C${Math.round(startX)} ${Math.round(arc)} ${Math.round(endX)} ${Math.round(arc)} ${Math.round(endX)} ${Math.round(endY)}`;
  } else {
    const flip = a.top < b.top;
    startY = flip ? aBottom + 3 : a.top - 3;
    if (relation === 'inside' || relation === 'to-area') {
      endY = flip ? b.top - 4 : bBottom + 4;
    }
    const bend = (endY - startY) / 2;
    pathD = `M${Math.round(startX)} ${Math.round(startY)} C${Math.round(startX + 36)} ${Math.round(startY + bend)} ${Math.round(endX + 36)} ${Math.round(endY - bend)} ${Math.round(endX)} ${Math.round(endY)}`;
  }

  return {
    horizontal,
    startX: Math.round(startX),
    startY: Math.round(startY),
    endX: Math.round(endX),
    endY: Math.round(endY),
    guideLineD,
    pathD,
  };
}
