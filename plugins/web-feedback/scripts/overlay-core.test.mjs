import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { normalizeBatch, renderMarkdown, validateStyleValue as serverValidateStyleValue } from '../commands/lib/schema.mjs';
import { computeAnchorAvoidance, locateAnchorInDocument, normalizeAnchor, releaseAnchorSpace } from '../overlay/src/core/anchor.mjs';
import {
  buildChoiceAnswersPayload,
  choicesSignature,
  clampQuickChoicesPos,
  computeQuickChoicesAvoidancePos,
  countAnsweredVisibleDimensions,
  isDimensionVisible,
  normalizeClientChoices,
  sanitizeChoiceDrafts,
  toggleDimensionChoice,
} from '../overlay/src/core/choices.mjs';
import { buildSelectorHint, findSourceRef, findStableId } from '../overlay/src/core/dom.mjs';
import {
  annotationFingerprint,
  buildDraftStorageKey,
  restoreDraftFromSession,
  saveDraftToSession,
} from '../overlay/src/core/draft-store.mjs';
import { attachCardDrag, attachDrag } from '../overlay/src/core/drag.mjs';
import { buildOfflineMarkdown } from '../overlay/src/core/markdown.mjs';
import {
  buildMoveTarget,
  computeMoveCurveGeometry,
  computeMoveDelta,
  describeMoveShort,
  isInvalidMovePair,
} from '../overlay/src/core/move-intent.mjs';
import { applyStageMode, inertControlAt, resolveStageMode } from '../overlay/src/core/top-layer.mjs';
import { classifyLinkNavigation } from '../overlay/src/core/nav-guard.mjs';
import {
  applyTextOverrideSafe,
  buildPreviewCssForEntries,
  computeNetStyleTweaks,
  computeNetTextOverride,
  findSingleEditableTextNode,
  normalizeStyleCompare,
  resolveReplayTargetElement,
  restoreTextOverrideSafe,
  validateStyleValue,
} from '../overlay/src/core/style-tweak.mjs';
import {
  detectMagicMime,
  escapeMarkdownCaption,
  formatCandidateDisplay,
  formatCandidateShort,
  parsePairCode,
  sanitizePagePath,
} from '../overlay/src/core/utils.mjs';
import { attachDockDrag } from '../overlay/src/ui/dock.mjs';

test('only an active, visible editor above a page modal can take modal focus', () => {
  const active = {
    supportsPopover: true, constructableStyles: true,
    visible: true, frameActive: true, frameVisible: true, surfaceActive: true, pageModal: true,
  };
  assert.equal(resolveStageMode(active), 'modal');
  for (const key of ['visible', 'frameActive', 'frameVisible', 'surfaceActive', 'pageModal']) {
    assert.equal(resolveStageMode({ ...active, [key]: false }), 'popover', key);
  }
  for (const key of ['supportsPopover', 'constructableStyles']) {
    assert.equal(resolveStageMode({ ...active, [key]: false }), 'legacy-fixed', key);
  }
});

test('stage transitions never overlap native modes and hiding releases the top layer', () => {
  let showing = false;
  const stage = {
    open: false,
    popover: null,
    matches(selector) {
      assert.equal(selector, ':popover-open');
      return showing;
    },
    showPopover() {
      assert.equal(this.open, false);
      assert.equal(this.popover, 'manual');
      showing = true;
    },
    hidePopover() { showing = false; },
    showModal() {
      assert.equal(showing, false);
      assert.equal(this.popover, null);
      assert.equal(this.open, false);
      this.open = true;
    },
    close() { this.open = false; },
  };
  for (const mode of ['popover', 'modal', 'modal', 'popover', 'modal']) {
    applyStageMode(stage, mode, { visible: true });
    assert.equal(stage.open, mode === 'modal');
    assert.equal(showing, mode === 'popover');
  }
  applyStageMode(stage, 'popover', { visible: false });
  assert.equal(stage.open || showing, false);
  applyStageMode(stage, 'popover', { visible: true });
  assert.equal(showing, true);
  applyStageMode(stage, 'popover', { visible: false });
  assert.equal(showing, false);
});

test('inert overlay hit testing clips scrolled tabs and options before routing dialog clicks', (t) => {
  const previous = globalThis.getComputedStyle;
  t.after(() => {
    if (previous) globalThis.getComputedStyle = previous;
    else delete globalThis.getComputedStyle;
  });
  globalThis.getComputedStyle = (el) => el.style;
  const stage = { querySelectorAll: (selector) => selector === '.wf-quick-choices button' ? controls : [] };
  const box = (parentElement, left, top, width, height, overflow = {}) => ({
    parentElement, style: { visibility: 'visible', overflowX: 'visible', overflowY: 'visible', ...overflow },
    getBoundingClientRect: () => ({ left, top, right: left + width, bottom: top + height, width, height }),
  });
  const tabs = box(stage, 0, 100, 100, 30, { overflowX: 'auto' });
  const body = box(stage, 0, 130, 200, 100, { overflowY: 'scroll' });
  const row = box(body, 0, 50, 200, 30);
  const controls = [
    box(tabs, 80, 100, 70, 30), box(stage, 110, 100, 40, 30),
    box(row, 0, 50, 150, 30), box(body, 0, 220, 150, 40), box(stage, 0, 230, 150, 30),
  ];
  const names = ['tab', 'collapse', 'hidden option', 'option', 'next'];
  const hit = (clientX, clientY) => names[controls.indexOf(inertControlAt(stage, { clientX, clientY }))] ?? 'page';
  assert.deepEqual([hit(90, 110), hit(120, 110), hit(50, 60), hit(50, 225), hit(50, 240)],
    ['tab', 'collapse', 'page', 'option', 'next']);
});

function dragFixture(t) {
  // Node's EventTarget has no DOM ancestors. Dispatch window capture before
  // the page gets a chance to stop an event from bubbling back to window.
  const capture = new EventTarget();
  const bubble = new EventTarget();
  const phase = (options) => options === true || options?.capture ? capture : bubble;
  const previous = globalThis.window;
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  globalThis.window = {
    innerWidth: 800, innerHeight: 600,
    addEventListener(type, fn, options) { phase(options).addEventListener(type, fn); },
    removeEventListener(type, fn, options) { phase(options).removeEventListener(type, fn); },
  };
  const handle = new EventTarget();
  const captured = new Set();
  handle.setPointerCapture = (id) => captured.add(id);
  handle.hasPointerCapture = (id) => captured.has(id);
  handle.releasePointerCapture = (id) => captured.delete(id);
  const element = {
    getBoundingClientRect: () => ({ left: 40, top: 50, width: 120, height: 80 }),
    classList: new Set(), style: {},
  };
  let active = null;
  const options = {
    handle, dragShieldEl: { hidden: true },
    getActiveCleanup: () => active,
    setActiveCleanup: (fn) => { active = fn; },
  };
  function send(type, init = {}, stopAtPage = false) {
    const event = Object.assign(new Event(type, { cancelable: true, bubbles: type !== 'blur' }), {
      button: 0, clientX: 60, clientY: 70, pointerId: 1, ...init,
    });
    if (type === 'pointerdown') handle.dispatchEvent(event);
    else if (type === 'blur') bubble.dispatchEvent(event);
    else {
      capture.dispatchEvent(event);
      if (!stopAtPage) bubble.dispatchEvent(event);
    }
    return event;
  }
  return { options, element, send };
}

test('dock grip drag finishes even when the page stops pointerup bubbling', (t) => {
  const { options, element, send } = dragFixture(t);
  options.handle.closest = (selector) => selector === 'button' ? options.handle : null;
  const state = {};
  attachDockDrag({ ...options, dockEl: element, state });
  send('pointerdown');
  assert.equal(options.dragShieldEl.hidden, false);
  send('pointermove', { clientX: 63 });
  assert.equal(state.dockPos, undefined);
  send('pointermove', { clientX: 65.5, clientY: 800 });
  assert.deepEqual(state.dockPos, { left: 45.5, top: 512 });
  assert.ok(element.classList.has('is-dragged'));
  assert.deepEqual(element.style, { transform: 'none', left: '46px', top: '512px', bottom: 'auto' });
  send('pointerup', {}, true);
  assert.equal(options.dragShieldEl.hidden, true);
  assert.equal(options.getActiveCleanup(), null);
  assert.equal(options.handle.hasPointerCapture(1), false);
});

for (const type of ['pointerup', 'pointercancel']) {
  test(`dock drag ignores another pointer's ${type}`, (t) => {
    const { options, element, send } = dragFixture(t);
    const state = {};
    attachDockDrag({ ...options, dockEl: element, state });
    send('pointerdown');
    send(type, { pointerId: 2 });
    assert.equal(options.dragShieldEl.hidden, false);
    send('pointermove', { clientY: 74 }, true);
    assert.deepEqual(state.dockPos, { left: 40, top: 54 });
    send(type, {}, true);
    assert.equal(options.dragShieldEl.hidden, true);
  });
}

test('drag ignores secondary buttons and nested controls, and only a stationary pointerup counts as a tap', (t) => {
  const { options, element, send } = dragFixture(t);
  const moves = [];
  const ends = [];
  attachDrag({
    ...options, element, thresholdPx: 4, ignoreSelector: 'button',
    onMove: (pos) => moves.push(pos),
    onEnd: (end) => ends.push(end),
  });
  assert.equal(send('pointerdown', { button: 2 }).defaultPrevented, false);
  options.handle.closest = (selector) => selector === 'button' ? options.handle : null;
  assert.equal(send('pointerdown').defaultPrevented, false);
  assert.equal(options.getActiveCleanup(), null);
  options.handle.closest = () => null;
  assert.equal(send('pointerdown').defaultPrevented, true);
  send('pointermove', { pointerId: 2, clientX: 100 }, true);
  send('pointermove', { clientX: 62, clientY: 72 }, true);
  send('pointerup', { clientX: 62 }, true);
  assert.deepEqual(moves, []);
  assert.deepEqual(ends, [{ isTap: true, startX: 60, startY: 70 }]);

  send('pointerdown');
  send('pointermove', { clientX: 64 }, true);
  send('pointermove', { clientX: 61 }, true);
  send('pointerup', {}, true);
  assert.deepEqual(moves, [{ left: 44, top: 50 }, { left: 41, top: 50 }]);
  send('pointerdown');
  send('pointercancel', {}, true);
  assert.deepEqual(ends.map((end) => end.isTap), [true, false, false]);
});

test('drag preemption releases only the old capture and blur ends the new drag without a tap', (t) => {
  const { options, element, send } = dragFixture(t);
  const ends = [];
  attachDrag({ ...options, element, onMove: assert.fail, onEnd: ({ isTap }) => ends.push(isTap) });
  send('pointerdown');
  const first = options.getActiveCleanup();
  assert.ok(options.handle.hasPointerCapture(1));
  send('pointerdown', { pointerId: 2 });
  const second = options.getActiveCleanup();
  first();
  assert.equal(options.handle.hasPointerCapture(1), false);
  assert.ok(options.handle.hasPointerCapture(2));
  assert.equal(options.dragShieldEl.hidden, false);
  assert.equal(options.getActiveCleanup(), second);
  send('pointerup');
  assert.deepEqual(ends, []);
  send('blur');
  assert.equal(options.getActiveCleanup(), null);
  assert.equal(options.dragShieldEl.hidden, true);
  assert.equal(options.handle.hasPointerCapture(2), false);
  send('pointermove', { pointerId: 2, clientX: 80 });
  send('pointerup', { pointerId: 2 });
  assert.deepEqual(ends, [false]);
});

test('card headers move immediately, round and clamp positions even without pointer capture', (t) => {
  const { options, element, send } = dragFixture(t);
  options.handle.setPointerCapture = () => { throw new Error('capture unavailable'); };
  const card = {};
  attachCardDrag({ ...options, element, getCard: () => card });
  send('pointerdown');
  send('pointermove', { clientX: 61.5, clientY: 69 }, true);
  assert.deepEqual(card.pos, { left: 42, top: 49 });
  assert.deepEqual(element.style, { left: '42px', top: '49px' });
  send('pointermove', { clientX: -50, clientY: 900 }, true);
  assert.deepEqual(card.pos, { left: 8, top: 512 });
  assert.deepEqual(element.style, { left: '8px', top: '512px' });
  options.getActiveCleanup()();
  assert.equal(options.dragShieldEl.hidden, true);
});

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

test('utils sanitizePagePath strips served launch prefix, query and sensitive hash', () => {
  const token = 'a'.repeat(64);
  assert.equal(sanitizePagePath(`/s/${token}/#section-1?x=1`), '/#section-1');
  assert.equal(sanitizePagePath(`/s/${token}/orders?secret=1#access_token=abc`), '/orders');
  assert.equal(sanitizePagePath('https://example.invalid/orders?q=1#/orders/42?tab=a'), '/orders#/orders/42');
  assert.equal(parsePairCode(`http://127.0.0.1:43210#${'f'.repeat(64)}`).ok, true);
  assert.equal(parsePairCode('https://example.com#abc').ok, false);
  assert.equal(detectMagicMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
  assert.equal(formatCandidateShort('a'), '方案 A');
  assert.equal(formatCandidateDisplay({ id: 'A', label: '宽幅双列' }), '方案 A · 宽幅双列');
  assert.equal(formatCandidateDisplay({ id: 'B', label: '方案 B · 抽屉' }), '方案 B · 抽屉');
  assert.match(escapeMarkdownCaption('<img src=x>\nline2'), /&lt;img src\\=x&gt; line2/);
});

test('draft-store isolates keys by revision and marks reloaded attachments missing', () => {
  const storage = createMemoryStorage();
  const key = buildDraftStorageKey({
    mode: 'compare-host',
    source: 'compare-shell',
    revision: 'r1',
    candidates: [{ id: 'A', label: '甲' }, { id: 'B', label: '乙' }],
    pathname: '/compare.html',
  });
  const keyR2 = buildDraftStorageKey({
    mode: 'compare-host',
    source: 'compare-shell',
    revision: 'r2',
    candidates: [{ id: 'A', label: '甲' }, { id: 'B', label: '乙' }],
    pathname: '/compare.html',
  });
  assert.notEqual(key, keyR2);

  const state = {
    revision: 'r1',
    idempotencyKey: 'key-1',
    batchExportedOrLocked: false,
    selectionMode: 'single',
    prefStatus: 'preferred',
    prefCandidateIds: ['B'],
    summaryNote: '总结',
    annotations: [{
      id: 'ann-1',
      createdAt: '2026-12-21T00:00:00.000Z',
      pagePath: '/',
      candidateId: 'B',
      viewport: { w: 1280, h: 720 },
      target: { kind: 'page', precision: 'page' },
      comment: '草稿意见',
      attachments: [{ clientId: 'c1', filename: 'a.png', mime: 'image/png', bytes: 8, dataBase64: 'AAAA' }],
    }],
  };
  saveDraftToSession(key, state, storage);
  assert.doesNotMatch(storage.getItem(key), /AAAA/);

  const restored = {
    revision: 'r1',
    idempotencyKey: 'fresh',
    batchExportedOrLocked: false,
    selectionMode: 'single',
    prefStatus: 'unanswered',
    prefCandidateIds: [],
    summaryNote: '',
    annotations: [],
  };
  assert.equal(restoreDraftFromSession(key, restored, {
    candidates: [{ id: 'A', label: '甲' }, { id: 'B', label: '乙' }],
    storage,
  }), true);
  assert.equal(restored.prefStatus, 'preferred');
  assert.deepEqual(restored.prefCandidateIds, ['B']);
  assert.equal(restored.annotations.length, 1);
  assert.equal(restored.annotations[0].attachments[0].missing, true);
  assert.notEqual(annotationFingerprint(state.annotations[0]), annotationFingerprint(restored.annotations[0]));

  // F11: annotationFingerprint sensitivity for styleTweaks, textOverride, and move relation
  const baseElAnn = {
    id: 'ann-fp',
    createdAt: '2026-12-21T00:00:00.000Z',
    pagePath: '/orders',
    candidateId: null,
    viewport: { w: 1280, h: 720 },
    target: {
      kind: 'element', precision: 'element', tag: 'button', role: 'button', text: '保存',
      containerLabel: null, sourceRef: null, stableId: 'save', selectorHint: '#save',
      rect: { x: 0, y: 0, w: 80, h: 32 }, point: { x: 40, y: 16 }, depthAdjusted: 0,
    },
    comment: '',
    attachments: [],
    styleTweaks: [{ property: 'fontSize', original: '14px', value: '18px' }],
    textOverride: { original: '保存', value: '立即保存' },
  };
  assert.notEqual(
    annotationFingerprint(baseElAnn),
    annotationFingerprint({ ...baseElAnn, styleTweaks: [{ property: 'fontSize', original: '14px', value: '20px' }] }),
    'styleTweaks change must change annotationFingerprint',
  );
  assert.notEqual(
    annotationFingerprint(baseElAnn),
    annotationFingerprint({ ...baseElAnn, textOverride: { original: '保存', value: '提交' } }),
    'textOverride change must change annotationFingerprint',
  );
  const moveAnn = {
    ...baseElAnn,
    styleTweaks: undefined,
    textOverride: undefined,
    target: {
      kind: 'move',
      precision: 'element-to-element',
      source: baseElAnn.target,
      destination: { ...baseElAnn.target, stableId: 'other', selectorHint: '#other' },
      relation: 'before',
      delta: { dx: 10, dy: 0 },
    },
  };
  assert.notEqual(
    annotationFingerprint(moveAnn),
    annotationFingerprint({ ...moveAnn, target: { ...moveAnn.target, relation: 'after' } }),
    'move relation change must change annotationFingerprint',
  );
});

test('markdown renders offline feedback without base64 and with feedback-only notice', () => {
  const md = buildOfflineMarkdown({
    title: '对比评审',
    source: 'compare-shell',
    revision: 'r1',
    candidates: [{ id: 'A', label: '布局 A' }, { id: 'B', label: '布局 B' }],
    preference: { status: 'preferred', mode: 'single', candidateIds: ['B'] },
    summaryNote: '整体建议',
    annotations: [{
      id: 'ann-1',
      createdAt: '2026-12-21T00:00:00.000Z',
      pagePath: '/#sec',
      candidateId: 'B',
      viewport: { w: 1440, h: 900 },
      target: { kind: 'page', precision: 'page' },
      comment: '保留这一版',
      attachments: [{ filename: 'shot.png', dataBase64: 'SHOULD_NOT_APPEAR' }],
    }],
  });
  assert.match(md, /feedback-only/);
  assert.match(md, /方案 B · 布局 B/);
  assert.match(md, /\[image: shot\.png/);
  assert.doesNotMatch(md, /SHOULD_NOT_APPEAR/);
});

test('nav-guard classifies in-page hash anchors, re-entrant parent URLs, and escape targets', () => {
  const parentServed = 'http://127.0.0.1:43210/s/' + 'a'.repeat(64) + '/';
  const parentFile = 'file:///tmp/compare.html';

  assert.deepEqual(classifyLinkNavigation({ rawHref: '#section-2', parentHref: parentServed }), {
    action: 'hash-scroll',
    hash: '#section-2',
  });
  assert.deepEqual(classifyLinkNavigation({ rawHref: '#', parentHref: parentFile }), {
    action: 'hash-scroll',
    hash: '#',
  });
  assert.deepEqual(classifyLinkNavigation({ rawHref: '#sec', target: '_top', parentHref: parentFile }), {
    action: 'hash-scroll',
    hash: '#sec',
  });
  assert.equal(classifyLinkNavigation({ rawHref: '', parentHref: parentServed }).action, 'block-reentrant');
  assert.equal(classifyLinkNavigation({ rawHref: '?tab=2', parentHref: parentServed }).action, 'block-reentrant');
  assert.equal(classifyLinkNavigation({ rawHref: 'about:srcdoc', parentHref: parentFile }).action, 'block-reentrant');
  assert.deepEqual(classifyLinkNavigation({ rawHref: 'about:srcdoc#top', parentHref: parentFile }), {
    action: 'hash-scroll',
    hash: '#top',
  });
  assert.equal(classifyLinkNavigation({ rawHref: parentServed, parentHref: parentServed }).action, 'block-reentrant');
  assert.deepEqual(classifyLinkNavigation({ rawHref: `${parentServed}#pricing`, parentHref: parentServed }), {
    action: 'hash-scroll',
    hash: '#pricing',
  });
  assert.equal(classifyLinkNavigation({ rawHref: `${parentServed}?x=1`, parentHref: parentServed }).action, 'block-reentrant');
  assert.equal(classifyLinkNavigation({ rawHref: 'compare.html', parentHref: parentFile }).action, 'block-reentrant');
  assert.deepEqual(classifyLinkNavigation({ rawHref: 'compare.html#details', parentHref: parentFile }), {
    action: 'hash-scroll',
    hash: '#details',
  });
  assert.equal(classifyLinkNavigation({ rawHref: 'https://example.invalid', target: '_parent', parentHref: parentServed }).action, 'block-reentrant');
  assert.equal(classifyLinkNavigation({ rawHref: 'https://example.invalid', baseTarget: '_top', parentHref: parentServed }).action, 'block-reentrant');
  assert.equal(classifyLinkNavigation({ rawHref: 'data:text/html,<h1>x</h1>', target: '_top', parentHref: parentServed }).action, 'block-reentrant');
  assert.equal(classifyLinkNavigation({ rawHref: 'blob:https://example.invalid/123', target: '_parent', parentHref: parentServed }).action, 'block-reentrant');
  assert.equal(classifyLinkNavigation({ rawHref: 'data:text/html,<h1>x</h1>', baseTarget: '_top', parentHref: parentServed }).action, 'block-reentrant');
  assert.equal(classifyLinkNavigation({ rawHref: 'data:text/plain,hello', parentHref: parentServed }).action, 'allow');
  assert.equal(classifyLinkNavigation({ rawHref: 'javascript:void(0)', parentHref: parentServed }).action, 'allow');
  assert.equal(classifyLinkNavigation({ rawHref: 'mailto:a@b.invalid', parentHref: parentServed }).action, 'allow');
  assert.equal(classifyLinkNavigation({ rawHref: 'report.pdf', hasDownload: true, parentHref: parentServed }).action, 'allow');
  assert.equal(classifyLinkNavigation({ rawHref: 'https://example.invalid/docs', parentHref: parentServed }).action, 'allow');
});

test('choices pure logic enforces whenCandidate visibility, preserves hidden drafts, and omits hidden dims from payload & markdown', () => {
  const candidates = [{ id: 'A', label: '宽幅双列' }, { id: 'B', label: '窄幅抽屉' }];
  const choices = normalizeClientChoices([
    {
      id: 'filter-ui',
      label: '筛选区交互',
      mode: 'single',
      options: [
        { id: 'popover', label: '方案 A · 弹窗筛选', candidateId: 'A' },
        { id: 'drawer', label: '方案 B · 抽屉筛选', candidateId: 'B' },
      ],
    },
    {
      id: 'card-density',
      label: '卡片信息密度',
      mode: 'single',
      whenCandidate: 'A',
      options: [
        { id: 'compact', label: '紧凑三行' },
        { id: 'standard', label: '标准四行' },
      ],
    },
    {
      id: 'extras',
      label: '保留特性',
      mode: 'multi',
      options: [
        { id: 'badge', label: '状态徽章' },
        { id: 'shortcut', label: '快捷键提示' },
        { id: 'sort', label: '快捷排序' },
      ],
    },
  ], candidates);
  assert.equal(choices.length, 3);

  const prefNone = { status: 'unanswered' };
  const prefA = { status: 'preferred', mode: 'single', candidateIds: ['A'] };
  const prefB = { status: 'preferred', mode: 'single', candidateIds: ['B'] };

  assert.equal(isDimensionVisible(choices[1], prefNone), false);
  assert.equal(isDimensionVisible(choices[1], prefA), true);
  assert.equal(isDimensionVisible(choices[1], prefB), false);

  let drafts = {};
  drafts = toggleDimensionChoice(drafts, choices[0], 'preferred', 'popover');
  drafts = toggleDimensionChoice(drafts, choices[1], 'preferred', 'compact');
  drafts = toggleDimensionChoice(drafts, choices[2], 'preferred', 'badge');
  drafts = toggleDimensionChoice(drafts, choices[2], 'preferred', 'sort');

  // Under prefA: all 3 dims visible and answered
  assert.deepEqual(countAnsweredVisibleDimensions(choices, drafts, prefA), { answered: 3, total: 3 });
  const answersA = buildChoiceAnswersPayload(choices, drafts, prefA);
  assert.deepEqual(answersA.map((a) => a.dimensionId), ['filter-ui', 'card-density', 'extras']);
  assert.deepEqual(answersA[2], { dimensionId: 'extras', status: 'preferred', mode: 'multi', optionIds: ['badge', 'sort'] });

  // Switch to prefB: card-density hidden from payload AND markdown, yet draft preserved in drafts!
  assert.deepEqual(countAnsweredVisibleDimensions(choices, drafts, prefB), { answered: 2, total: 2 });
  const answersB = buildChoiceAnswersPayload(choices, drafts, prefB);
  assert.deepEqual(answersB.map((a) => a.dimensionId), ['filter-ui', 'extras']);
  const mdB = buildOfflineMarkdown({
    title: '细项测试',
    source: 'compare-shell',
    revision: 'r1',
    candidates,
    preference: prefB,
    choices,
    choiceAnswers: answersB,
    summaryNote: null,
    annotations: [],
  });
  assert.match(mdB, /## 细项偏好/);
  assert.match(mdB, /筛选区交互：方案 A · 弹窗筛选/);
  assert.doesNotMatch(mdB, /卡片信息密度/);

  // Switch back to prefA: hidden draft automatically restored!
  const answersRestored = buildChoiceAnswersPayload(choices, drafts, prefA);
  assert.deepEqual(answersRestored[1], {
    dimensionId: 'card-density',
    status: 'preferred',
    mode: 'single',
    optionIds: ['compact'],
  });

  // Neutral toggles & signature isolation
  drafts = toggleDimensionChoice(drafts, choices[0], 'deferred');
  assert.deepEqual(buildChoiceAnswersPayload(choices, drafts, prefA)[0], { dimensionId: 'filter-ui', status: 'deferred' });
  drafts = toggleDimensionChoice(drafts, choices[0], 'deferred');
  assert.deepEqual(buildChoiceAnswersPayload(choices, drafts, prefA)[0], { dimensionId: 'filter-ui', status: 'unanswered' });
  assert.notEqual(choicesSignature(choices), choicesSignature(choices.slice(0, 1)));

  // F8 (7c): dimension id "__proto__" must not lose state across toggles or JSON serialization
  const protoDims = normalizeClientChoices([
    { id: '__proto__', label: '原型键维度', mode: 'single', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] },
    { id: 'd2', label: '维度二', mode: 'single', options: [{ id: 'c', label: 'C' }, { id: 'd', label: 'D' }] },
  ], null);
  let protoDrafts = toggleDimensionChoice({}, protoDims[0], 'preferred', 'a');
  protoDrafts = toggleDimensionChoice(protoDrafts, protoDims[1], 'preferred', 'c');
  const protoPayload = buildChoiceAnswersPayload(protoDims, protoDrafts, null);
  assert.deepEqual(protoPayload[0], { dimensionId: '__proto__', status: 'preferred', mode: 'single', optionIds: ['a'] });
  const roundTripped = sanitizeChoiceDrafts(JSON.parse(JSON.stringify(protoDrafts)), protoDims);
  assert.deepEqual(buildChoiceAnswersPayload(protoDims, roundTripped, null)[0], {
    dimensionId: '__proto__', status: 'preferred', mode: 'single', optionIds: ['a'],
  });
});

test('style-tweak strict validators match server schema, eliminate net-zero diffs, and guard CSS serialization', () => {
  const cases = [
    ['fontSize', '16px', '16px'],
    ['fontSize', '1.25rem', '1.25rem'],
    ['fontSize', '-4px', null],
    ['fontSize', '16', null],
    ['fontSize', '16px; color: red', null],
    ['padding', '8px 12px 8px 12px', '8px 12px'],
    ['padding', '0 16px', '0 16px'],
    ['padding', '-4px', null],
    ['margin', '-8px auto 0 auto', '-8px auto 0'],
    ['gap', '8px 8px', '8px'],
    ['gap', '8px 12px 16px', null],
    ['borderRadius', '8px 8px 8px 8px', '8px'],
    ['width', 'auto', 'auto'],
    ['height', '100%', '100%'],
    ['fontWeight', '600', '600'],
    ['fontWeight', '950', null],
    ['textAlign', 'center', 'center'],
    ['textAlign', 'middle', null],
    ['color', '#2563EB', '#2563eb'],
    ['color', '#f0a', '#ff00aa'],
    ['color', 'rgb(37, 99, 235)', '#2563eb'],
    ['backgroundColor', 'rgba(0, 0, 0, 0)', 'transparent'],
    ['backgroundColor', 'transparent', 'transparent'],
    ['backgroundColor', 'url(javascript:alert(1))', null],
    ['display', 'none', 'none'],
    ['display', 'block', null],
    // F6: strict CSS syntax & channel/alpha bounds
    ['fontSize', '24.px', null],
    ['padding', '12.rem 0', null],
    ['color', 'rgb(999, 0, 0)', null],
    ['color', 'rgba(0, 0, 0, 5)', null],
    ['color', 'rgb(255, 0 0 / 0.5)', null],
    ['color', 'rgb(10% 20, 30)', null],
    ['color', 'rgb(10%, 20, 30)', null],
    ['color', 'rgb(101%, 0%, 0%)', null],
    ['backgroundColor', 'hsl(120, 50% 50% / 0.5)', null],
    ['backgroundColor', 'hsl(120, 150%, 50%)', null],
    ['color', 'rgb(255 0 128 / 50%)', 'rgba(255, 0, 128, 0.5)'],
    ['backgroundColor', 'hsl(120 50% 50% / 0.5)', 'hsla(120, 50%, 50%, 0.5)'],
    // R2-F6: tiny finite CSS numbers avoid scientific notation & stay idempotent under re-validation
    ['fontSize', '0.0000001px', '0.0000001px'],
    ['margin', '-0.0000001px', '-0.0000001px'],
    ['color', 'hsl(0.0000001turn, 50%, 50%)', 'hsl(0.0000001turn, 50%, 50%)'],
    ['backgroundColor', 'hsl(120, 0.0000001%, 50%)', 'hsl(120, 0.0000001%, 50%)'],
    ['color', 'rgba(10, 20, 30, 0.0001)', 'transparent'],
  ];
  for (const [prop, val, expected] of cases) {
    const clientNorm = validateStyleValue(prop, val);
    const serverNorm = serverValidateStyleValue(prop, val);
    assert.equal(clientNorm, expected, `client validateStyleValue(${prop}, ${val})`);
    assert.equal(serverNorm, expected, `server validateStyleValue(${prop}, ${val})`);
    if (expected !== null) {
      assert.doesNotMatch(clientNorm, /\de[+-]?\d/i, `client normalized CSS must not use scientific notation: ${clientNorm}`);
      assert.equal(validateStyleValue(prop, clientNorm), clientNorm, `client validateStyleValue must be idempotent for ${clientNorm}`);
      assert.equal(serverValidateStyleValue(prop, serverNorm), serverNorm, `server validateStyleValue must be idempotent for ${serverNorm}`);
    }
  }

  // Net-change elimination: equivalent shorthand or rgb<->hex reverts to zero net tweaks
  const baseline = {
    fontSize: '14px',
    padding: '8px 12px',
    color: '#2563eb',
    backgroundColor: 'transparent',
    display: 'block',
  };
  assert.deepEqual(
    computeNetStyleTweaks(baseline, {
      fontSize: '14px',
      padding: '8px 12px 8px 12px',
      color: 'rgb(37, 99, 235)',
      backgroundColor: 'rgba(0, 0, 0, 0)',
    }),
    [],
  );
  const net = computeNetStyleTweaks(baseline, {
    fontSize: '18px',
    display: 'none',
    color: '#dc2626',
  });
  assert.equal(net.length, 3);
  assert.equal(normalizeStyleCompare('color', '#DC2626'), '#dc2626');
  assert.equal(computeNetTextOverride('旧文案', '旧文案'), null);
  assert.deepEqual(computeNetTextOverride('旧文案', '新文案'), { original: '旧文案', value: '新文案' });

  // CSS serialization drops any tampered/invalid property value
  const css = buildPreviewCssForEntries([{
    token: 'wft-1',
    tweaks: [
      { property: 'fontSize', original: '14px', value: '20px' },
      { property: 'color', original: '#000', value: 'red; background: url(x)' },
    ],
  }]);
  assert.equal(css, '[data-wf-tweak-id="wft-1"] { font-size: 20px !important; }');
});

test('single Text node eligibility and safe apply/restore guard never overwrite host-mutated text', () => {
  const singleTextNode = { nodeType: 3, nodeValue: '提交订单', isConnected: true };
  const validEl = {
    nodeType: 1,
    tagName: 'BUTTON',
    isContentEditable: false,
    children: [],
    childNodes: [singleTextNode],
    closest: () => null,
  };
  assert.equal(findSingleEditableTextNode(validEl), singleTextNode);

  // Reject element with child elements, >1 Text nodes, or form input tag
  assert.equal(findSingleEditableTextNode({ ...validEl, children: [{ nodeType: 1 }] }), null);
  assert.equal(findSingleEditableTextNode({ ...validEl, childNodes: [singleTextNode, { nodeType: 3, nodeValue: '2' }] }), null);
  assert.equal(findSingleEditableTextNode({ ...validEl, tagName: 'INPUT' }), null);
  assert.equal(findSingleEditableTextNode({ ...validEl, isContentEditable: true }), null);

  // Safe apply + restore when untouched
  const rec = { node: singleTextNode, original: '提交订单', appliedValue: '提交订单' };
  assert.deepEqual(applyTextOverrideSafe(rec, '立即下单'), { ok: true });
  assert.equal(singleTextNode.nodeValue, '立即下单');
  assert.deepEqual(restoreTextOverrideSafe(rec), { ok: true, restored: true });
  assert.equal(singleTextNode.nodeValue, '提交订单');

  // Host framework mutates nodeValue while override is active -> restore MUST NOT clobber host update!
  assert.deepEqual(applyTextOverrideSafe(rec, '草稿文案'), { ok: true });
  singleTextNode.nodeValue = 'React 更新后的最新文案';
  assert.deepEqual(restoreTextOverrideSafe(rec), { ok: false, restored: false, reason: 'host-mutated' });
  assert.equal(singleTextNode.nodeValue, 'React 更新后的最新文案');

  // Disconnected node -> no-op
  singleTextNode.isConnected = false;
  assert.deepEqual(restoreTextOverrideSafe(rec), { ok: false, restored: false, reason: 'disconnected' });
});

test('move-intent enforces live DOM self/descendant cycle guard, finite delta, and SVG curve geometry', () => {
  const child = { contains: () => false };
  const parent = { contains: (other) => other === parent || other === child };
  const sibling = { contains: (other) => other === sibling };

  assert.equal(isInvalidMovePair(parent, parent).invalid, true);
  assert.equal(isInvalidMovePair(parent, child).invalid, true);
  assert.equal(isInvalidMovePair(parent, sibling).invalid, false);
  assert.equal(isInvalidMovePair(parent, null).invalid, false);

  // F7: shadow-including ancestor cycle guard (host.contains(shadowChild) is false in DOM)
  const shadowHost = { contains: () => false };
  const shadowRoot = { host: shadowHost, parentNode: null };
  const shadowInner = { parentNode: shadowRoot, contains: () => false };
  const shadowBtn = { parentNode: shadowInner, contains: () => false };
  assert.equal(isInvalidMovePair(shadowHost, shadowBtn).invalid, true, 'must reject moving shadow host into its open shadow descendant');

  const srcSnap = {
    kind: 'element', precision: 'element', tag: 'button', role: 'button', text: '导出',
    containerLabel: null, sourceRef: null, stableId: 'btn-export', selectorHint: '#btn-export',
    rect: { x: 200, y: 100, w: 80, h: 32 }, point: { x: 240, y: 116 }, depthAdjusted: 0,
  };
  const dstSnap = {
    kind: 'element', precision: 'element', tag: 'button', role: 'button', text: '筛选',
    containerLabel: null, sourceRef: null, stableId: 'btn-filter', selectorHint: '#btn-filter',
    rect: { x: 60, y: 100, w: 80, h: 32 }, point: { x: 100, y: 116 }, depthAdjusted: 0,
  };
  const areaSnap = { kind: 'area', precision: 'area', rect: { x: 400, y: 300, w: 36, h: 24 }, scroll: { x: 0, y: 0 } };

  assert.deepEqual(computeMoveDelta(srcSnap.rect, dstSnap.rect), { dx: -140, dy: 0 });
  const moveEl = buildMoveTarget({ sourceSnapshot: srcSnap, destSnapshot: dstSnap, relation: 'before' });
  assert.equal(moveEl.precision, 'element-to-element');
  assert.equal(moveEl.relation, 'before');
  assert.match(describeMoveShort(moveEl), /导出.*筛选.*放到前面/);

  const moveArea = buildMoveTarget({ sourceSnapshot: srcSnap, destSnapshot: areaSnap, relation: 'before' });
  assert.equal(moveArea.precision, 'element-to-area');
  assert.equal(moveArea.relation, 'to-area');

  const geom = computeMoveCurveGeometry(
    { left: 200, top: 100, width: 80, height: 32, right: 280, bottom: 132 },
    { left: 60, top: 100, width: 80, height: 32, right: 140, bottom: 132 },
    'before',
  );
  assert.equal(geom.horizontal, true);
  assert.ok(geom.pathD.startsWith('M'));
  assert.ok(geom.guideLineD.startsWith('M'));
});

test('resolveReplayTargetElement requires matching pagePath and unambiguous unique identity', () => {
  const elA = { nodeType: 1, tagName: 'BUTTON' };
  const elDup1 = { nodeType: 1, tagName: 'BUTTON' };
  const elDup2 = { nodeType: 1, tagName: 'BUTTON' };
  const fakeDoc = {
    querySelectorAll(sel) {
      if (sel === '[data-testid="save-btn"]') return [elA];
      if (sel === '[data-testid="dup"]') return [elDup1, elDup2];
      return [];
    },
  };
  const ann = {
    pagePath: '/orders',
    target: { kind: 'element', precision: 'element', tag: 'button', stableId: 'save-btn', sourceRef: null, selectorHint: '#save' },
  };
  // Different pagePath MUST NOT replay!
  assert.equal(resolveReplayTargetElement(ann, '/settings', fakeDoc, null), null);
  // Matching pagePath + unique stableId replays!
  assert.equal(resolveReplayTargetElement(ann, '/orders', fakeDoc, null), elA);
  // Ambiguous duplicate match MUST NOT replay!
  assert.equal(resolveReplayTargetElement({ ...ann, target: { ...ann.target, stableId: 'dup' } }, '/orders', fakeDoc, null), null);

  // F1: inherited ancestor stableId/sourceRef must NEVER hijack parent container; fall back to unique selectorHint + support data-anchor
  const mk = (tag, attrs = {}, parent = null, text = '') => {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: attrs.id || '',
      parentElement: parent,
      children: [],
      childNodes: text ? [{ nodeType: 3, nodeValue: text }] : [],
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      hasAttribute: (k) => k in attrs,
    };
    if (parent) {
      parent.children.push(el);
      parent.childNodes.push(el);
    }
    return el;
  };
  const prevDoc = globalThis.document;
  try {
    const body = mk('body');
    const card = mk('div', { id: 'pricing-card' }, body);
    const badge = mk('div', { class: 'badge' }, card, 'Limited Offer');
    const srcCard = mk('div', { 'data-source-ref': 'Card.tsx:10' }, body);
    const srcInner = mk('div', { class: 'inner' }, srcCard, 'Inner Copy');
    const hero = mk('section', { id: 'hero' }, body);
    const cta = mk('button', { class: 'cta' }, hero, 'Buy Now');
    const anchorBtn = mk('button', { 'data-anchor': 'anchor-cta' }, body, 'Anchor');
    globalThis.document = { body, documentElement: { nodeType: 1, tagName: 'HTML' } };
    const domMap = {
      '[id="pricing-card"]': [card],
      '#pricing-card > div': [badge],
      '[data-source-ref="Card.tsx:10"]': [srcCard],
      'div:nth-of-type(2) > div': [srcInner],
      '[id="hero"]': [hero],
      '#hero > button': [cta],
      '[data-anchor="anchor-cta"]': [anchorBtn],
    };
    const mockDoc = { querySelectorAll: (s) => domMap[s] || [] };

    const badgeTarget = {
      kind: 'element', precision: 'element', tag: 'div',
      stableId: findStableId(badge), sourceRef: null,
      selectorHint: buildSelectorHint(badge), text: 'Limited Offer',
    };
    assert.equal(resolveReplayTargetElement({ pagePath: '/p', target: badgeTarget }, '/p', mockDoc, null), badge, 'must resolve to child badge, not parent #pricing-card');

    const srcInnerTarget = {
      kind: 'element', precision: 'element', tag: 'div',
      stableId: null, sourceRef: findSourceRef(srcInner),
      selectorHint: buildSelectorHint(srcInner), text: 'Inner Copy',
    };
    assert.equal(resolveReplayTargetElement({ pagePath: '/p', target: srcInnerTarget }, '/p', mockDoc, null), srcInner, 'must resolve to child inner div, not parent data-source-ref');

    const ctaTarget = {
      kind: 'element', precision: 'element', tag: 'button',
      stableId: findStableId(cta), sourceRef: null,
      selectorHint: buildSelectorHint(cta), text: 'Buy Now',
    };
    assert.equal(resolveReplayTargetElement({ pagePath: '/p', target: ctaTarget }, '/p', mockDoc, null), cta, 'must fall back to selectorHint when stableId belongs to ancestor');

    const anchorTarget = {
      kind: 'element', precision: 'element', tag: 'button',
      stableId: findStableId(anchorBtn), sourceRef: null,
      selectorHint: buildSelectorHint(anchorBtn), text: 'Anchor',
    };
    assert.equal(resolveReplayTargetElement({ pagePath: '/p', target: anchorTarget }, '/p', mockDoc, null), anchorBtn, 'must resolve data-anchor elements');

    // When child is gone after reload, must return null rather than hijacking parent card
    const missingChildDoc = { querySelectorAll: (s) => (s === '[id="pricing-card"]' ? [card] : []) };
    assert.equal(resolveReplayTargetElement({ pagePath: '/p', target: badgeTarget }, '/p', missingChildDoc, null), null, 'must return null when child is removed rather than matching parent');
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('dual Markdown parity: offline client markdown and server schema renderMarkdown preserve choices, tweaks, textOverride, move & escaping', () => {
  const rawPayload = {
    schemaVersion: 2,
    idempotencyKey: randomUUID(),
    source: 'compare-shell',
    title: '双端一致 <test>',
    revision: 'r2',
    candidates: [{ id: 'A', label: '宽幅双列' }, { id: 'B', label: '窄幅抽屉' }],
    preference: { status: 'preferred', mode: 'single', candidateIds: ['A'] },
    choices: [
      { id: 'd1', label: '筛选区', mode: 'single', whenCandidate: null, options: [{ id: 'o1', label: '弹窗 [A]', candidateId: 'A' }, { id: 'o2', label: '抽屉', candidateId: 'B' }] },
      { id: 'd2', label: '仅B可见', mode: 'single', whenCandidate: 'B', options: [{ id: 'x', label: 'X', candidateId: null }, { id: 'y', label: 'Y', candidateId: null }] },
    ],
    choiceAnswers: [
      { dimensionId: 'd1', status: 'preferred', mode: 'single', optionIds: ['o1'] },
    ],
    annotations: [
      {
        id: 'ann-style',
        createdAt: '2026-12-21T00:00:00.000Z',
        pagePath: '/orders',
        candidateId: 'A',
        viewport: { w: 1440, h: 900 },
        target: {
          kind: 'element', precision: 'element', tag: 'button', role: 'button', text: '提交',
          containerLabel: null, sourceRef: null, stableId: 'btn-sub', selectorHint: '#btn-sub',
          rect: { x: 10, y: 20, w: 100, h: 36 }, point: { x: 60, y: 38 }, depthAdjusted: 0,
        },
        comment: '',
        attachments: [],
        styleTweaks: [{ property: 'fontSize', original: '14px', value: '18px' }],
        textOverride: { original: '提交', value: '立即提交 <ok>' },
      },
      {
        id: 'ann-move',
        createdAt: '2026-12-21T00:00:01.000Z',
        pagePath: '/orders',
        candidateId: 'A',
        viewport: { w: 1440, h: 900 },
        target: {
          kind: 'move',
          precision: 'element-to-element',
          source: {
            kind: 'element', precision: 'element', tag: 'button', role: 'button', text: 'LongLongLongLongLongLongLongLongLongTail',
            containerLabel: null, sourceRef: 'Toolbar.tsx:12', stableId: 'btn-export', selectorHint: '#export',
            rect: { x: 200, y: 20, w: 80, h: 32 }, point: { x: 240, y: 36 }, depthAdjusted: 0,
          },
          destination: {
            kind: 'element', precision: 'element', tag: 'button', role: 'button', text: 'DestLongLongLongLongLongLongLongLongDestEnd',
            containerLabel: null, sourceRef: 'Toolbar.tsx:8', stableId: 'btn-filter', selectorHint: '#filter',
            rect: { x: 80, y: 20, w: 80, h: 32 }, point: { x: 120, y: 36 }, depthAdjusted: 0,
          },
          relation: 'before',
          delta: { dx: -120, dy: 0 },
        },
        comment: '把导出挪到筛选前面',
        attachments: [],
      },
      {
        id: 'ann-move-area',
        createdAt: '2026-12-21T00:00:02.000Z',
        pagePath: '/orders',
        candidateId: 'A',
        viewport: { w: 1440, h: 900 },
        target: {
          kind: 'move',
          precision: 'element-to-area',
          source: {
            kind: 'element', precision: 'element', tag: 'button', role: 'button', text: '导出',
            containerLabel: null, sourceRef: null, stableId: 'btn-export', selectorHint: '#export',
            rect: { x: 200, y: 20, w: 80, h: 32 }, point: { x: 240, y: 36 }, depthAdjusted: 0,
          },
          destination: {
            kind: 'area', precision: 'area',
            rect: { x: 582, y: 588, w: 36, h: 24 },
            scroll: { x: 0, y: 120 },
          },
          relation: 'to-area',
          delta: { dx: 360, dy: 564 },
        },
        comment: '',
        attachments: [],
      },
    ],
    summaryNote: '总结 **bold**',
    verdictSemantics: 'feedback-only',
  };

  const { batch } = normalizeBatch(rawPayload);
  const serverMd = renderMarkdown({
    ...batch,
    batchId: 'batch-001',
    submittedAt: '2026-12-21T00:00:05.000Z',
    annotations: batch.annotations.map((a) => ({ ...a, attachments: [] })),
  });
  const clientMd = buildOfflineMarkdown(rawPayload);

  for (const [label, md] of [['server', serverMd], ['client', clientMd]]) {
    assert.match(md, /feedback-only/, `${label} must include feedback-only`);
    assert.match(md, /## 细项偏好/, `${label} must include 细项偏好`);
    assert.match(md, /筛选区：弹窗 \\\[A\\\]/, `${label} must escape choice option`);
    assert.doesNotMatch(md, /仅B可见/, `${label} must omit hidden whenCandidate dimension`);
    assert.match(md, /样式微调.*fontSize\\: 14px \\-&gt; 18px/, `${label} must include styleTweaks`);
    assert.match(md, /文案改字.*提交 \\-&gt; 立即提交 &lt;ok&gt;/, `${label} must escape textOverride`);
    assert.match(md, /移动关系.*放到前面/, `${label} must include move relation`);
    assert.match(md, /源元素.*LongLongLongLongLongLongLongLongLongTail/, `${label} must preserve full move source text (>32 chars)`);
    assert.match(md, /源元素.*btn\\-export/, `${label} must include move source stableId`);
    assert.match(md, /源元素.*Toolbar\\.tsx\\:12/, `${label} must include move source sourceRef`);
    assert.match(md, /源元素.*x\\=200, y\\=20, 80×32px/, `${label} must include move source rect`);
    assert.match(md, /落点目标.*DestLongLongLongLongLongLongLongLongDestEnd/, `${label} must preserve full move destination text (>32 chars)`);
    assert.match(md, /落点目标.*btn\\-filter/, `${label} must include move destination stableId`);
    assert.match(md, /落点目标.*x\\=582, y\\=588, 36×24px/, `${label} must include move area rect`);
    assert.match(md, /落点目标.*scroll\\=\\\(0, 120\\\)/, `${label} must include move area scroll`);
    assert.match(md, /参考位移.*dx\\=\\-120, dy\\=0/, `${label} must include move delta`);
    assert.match(md, /总结 \\\*\\\*bold\\\*\\\*/, `${label} must escape summaryNote`);
  }
});

test('choice bindings round trip without aliasing bootstrap or payload arrays and invalidate stale draft keys', async () => {
  const { serializeChoiceOption, getOptionCandidateIds } = await import('../overlay/src/core/choices.mjs');
  const candidates = [{ id: 'A', label: '甲' }, { id: 'B', label: '乙' }];
  const raw = [{ id: 'd', label: '布局', options: [
    { id: 'x', label: '双栏', candidateIds: [' B ', 'A'], anchor: ' #details ' },
    { id: 'y', label: '单栏', candidateIds: ['A'], anchor: null },
    { id: 'z', label: '其他', candidateIds: null },
  ] }];
  const choices = normalizeClientChoices(raw, candidates);
  raw[0].options[0].candidateIds.pop();
  const options = choices[0].options;
  assert.deepEqual(options, [
    { id: 'x', label: '双栏', candidateId: null, candidateIds: ['B', 'A'], anchor: '#details' },
    { id: 'y', label: '单栏', candidateId: 'A' },
    { id: 'z', label: '其他', candidateId: null },
  ]);
  assert.deepEqual(options.map(getOptionCandidateIds), [['B', 'A'], ['A'], []]);
  const exported = options.map(serializeChoiceOption);
  assert.deepEqual(exported, options);
  exported[0].candidateIds.reverse();
  assert.deepEqual(options[0].candidateIds, ['B', 'A']);
  const key = () => buildDraftStorageKey({ mode: 'compare-host', source: 'compare-shell', candidates, choices });
  const original = key();
  options[0].candidateIds.reverse();
  assert.notEqual(key(), original);
  options[0].candidateIds.reverse();
  options[0].anchor = 'details';
  assert.notEqual(key(), original);
});

test('client rejects invalid option bindings and anchor keys instead of silently stripping them', () => {
  const parse = (fields, candidates = [{ id: 'A' }, { id: 'B' }]) => normalizeClientChoices([
    { id: 'd', label: '布局', options: [{ id: 'x', label: '双栏', ...fields }, { id: 'y', label: '其他' }] },
  ], candidates);
  for (const candidateIds of [[], ['A', ' A '], ['Z'], [2], 'A', ['']]) assert.equal(parse({ candidateIds }), null);
  assert.equal(parse({ candidateId: 'A', candidateIds: ['B'] }), null);
  assert.equal(parse({ candidateIds: ['A'] }, null), null);
  assert.equal(parse({ candidateId: 'A' }, null), null);
  for (const anchor of ['#', ' ', 1, '#a\nb', 'x\u007f', '#' + 'a'.repeat(121)]) assert.equal(parse({ anchor }), null);
  const anchor = '#' + 'a'.repeat(120);
  assert.equal(parse({ anchor }, null)[0].options[0].anchor, anchor);
});

test('an already superseded anchor cannot navigate to another Hash route', async () => {
  const doc = { querySelectorAll: () => [], getElementById: () => null };
  const win = { location: { hash: '#current' }, setTimeout, requestAnimationFrame: setImmediate };
  await locateAnchorInDocument(doc, win, null, '#old', () => true);
  assert.equal(win.location.hash, '#current');
});

test('anchor normalization strips one hash and escapes attribute selector values', () => {
  assert.equal(normalizeAnchor(null), null);
  assert.equal(normalizeAnchor(' # '), null);
  const value = normalizeAnchor(' ##a"b\\c ');
  assert.equal(value.key, '#a"b\\c');
  assert.equal(value.escapedKey, '#a\\"b\\\\c');
});

test('Markdown annotates each selected option once in declared candidate order on both surfaces', () => {
  const batch = {
    schemaVersion: 2, idempotencyKey: 'b45553cb-5f28-4d0f-80a9-23d7b1e7af99', source: 'compare-shell',
    title: '比较', revision: null, candidates: [{ id: 'A', label: '甲' }, { id: 'B', label: '乙' }],
    preference: null, annotations: [], summaryNote: null, verdictSemantics: 'feedback-only',
    choices: [{ id: 'd', label: '布局', options: [{ id: 'x', label: '双栏', candidateId: 'A' }, { id: 'y', label: '其他' }] }],
    choiceAnswers: [{ dimensionId: 'd', status: 'preferred', mode: 'single', optionIds: ['x'] }],
  };
  batch.choices[0].mode = 'multi';
  batch.choices[0].options.push(
    { id: 'm', label: '共用', candidateIds: ['B', 'A'] },
    { id: 'n', label: '方案 A · 窄栏', candidateId: 'A' },
    { id: 'p', label: '方案 B / 方案 A · 共享', candidateIds: ['B', 'A'] },
    { id: 'q', label: '方案 A / B · 共享', candidateIds: ['B', 'A'] },
  );
  batch.choiceAnswers[0] = { dimensionId: 'd', status: 'preferred', mode: 'multi', optionIds: ['x', 'm', 'n', 'p', 'q'] };
  const expected = '布局：双栏（方案 A） \\+ 共用（方案 B / 方案 A） \\+ 方案 A · 窄栏 \\+ 方案 B / 方案 A · 共享 \\+ 方案 A / B · 共享';
  for (const md of [buildOfflineMarkdown(batch), renderMarkdown(normalizeBatch(batch).batch)]) {
    assert.ok(md.split('\n').some((line) => line.endsWith(expected)), md);
  }
});

test('quick choices track only visible answers, restore conditional summaries and recover focus', async () => {
  const { buildQuickChoiceSteps, countQuickChoiceProgress, resolveQuickChoiceStepKey } = await import('../overlay/src/core/choices.mjs');
  const candidates = [{ id: 'A', label: '甲' }, { id: 'B', label: '乙' }];
  const options = [{ id: 'x', label: '紧凑' }, { id: 'y', label: '宽松' }];
  const choices = normalizeClientChoices([
    { id: 'density', label: '密度', whenCandidate: 'A', options },
    { id: 'layout', label: '布局', options },
  ], candidates);
  const choiceDraftsByDim = toggleDimensionChoice({}, choices[0], 'preferred', 'x');
  const stepsFor = (preference) => buildQuickChoiceSteps({ isMulti: true, candidates, choices, preference, choiceDraftsByDim });
  const preferred = stepsFor({ status: 'preferred', mode: 'single', candidateIds: ['A'] });
  assert.deepEqual(preferred.map((s) => s.key), ['__pref__', 'density', 'layout']);
  assert.equal(resolveQuickChoiceStepKey(preferred, 'density'), 'density');
  assert.match(preferred[0].summary, /方案 A/);
  assert.equal(preferred[1].summary, '紧凑');
  assert.deepEqual(countQuickChoiceProgress(preferred), { answered: 2, total: 3 });
  const hidden = stepsFor({ status: 'deferred' });
  assert.equal(resolveQuickChoiceStepKey(hidden, 'density'), '__pref__');
  assert.deepEqual(hidden.map((s) => s.summary), ['暂不选', '未选']);
  assert.equal(hidden[1].index, 1);
  assert.deepEqual(countQuickChoiceProgress(hidden), { answered: 1, total: 2 });
  assert.deepEqual(stepsFor({ status: 'preferred', mode: 'single', candidateIds: ['A'] }), preferred);
  const single = buildQuickChoiceSteps({ isMulti: false, choices: choices.slice(1), preference: null, choiceDraftsByDim });
  assert.equal(resolveQuickChoiceStepKey(single, null), 'layout');
  assert.equal(resolveQuickChoiceStepKey([], null), null);
  assert.deepEqual(countQuickChoiceProgress(single), { answered: 0, total: 1 });
  const deferred = buildQuickChoiceSteps({
    isMulti: false, choices: choices.slice(1), preference: null, choiceDraftsByDim: { layout: { status: 'deferred' } },
  });
  assert.equal(deferred[0].summary, '暂不选');
  const collision = buildQuickChoiceSteps({
    isMulti: true, candidates, choices: [{ ...choices[1], id: '__pref__' }], preference: { status: 'none_fit' }, choiceDraftsByDim,
  });
  assert.notEqual(collision[0].key, collision[1].key);
  assert.equal(collision[0].summary, '都不合适');
});

test('quick choices yield to tools, editors, guard and other surfaces without losing open intent', async () => {
  const { shouldRenderQuickChoicesSurface } = await import('../overlay/src/core/choices.mjs');
  const open = { visible: true, hasQuickChoices: true, quickChoicesOpen: true, tool: 'browse' };
  assert.equal(shouldRenderQuickChoicesSurface(open), true);
  for (const [key, value] of Object.entries({
    visible: false, hasQuickChoices: false, quickChoicesOpen: false, tool: 'area', listOpen: true,
    summaryOpen: true, dirtyGuardOpen: true, composerOpen: true, moveCardOpen: true,
  })) {
    assert.equal(shouldRenderQuickChoicesSurface({ ...open, [key]: value }), false, key);
  }
});

test('clampQuickChoicesPos keeps freely dragged coordinates inside viewport bounds across drag and resize', () => {
  assert.deepEqual(
    clampQuickChoicesPos({ left: 120.4, top: 88.6 }, { width: 552, height: 220 }, { width: 1440, height: 900 }),
    { left: 120, top: 89 },
  );
  assert.deepEqual(
    clampQuickChoicesPos({ left: -50, top: -20 }, { width: 552, height: 220 }, { width: 1440, height: 900 }),
    { left: 8, top: 8 },
  );
  assert.deepEqual(
    clampQuickChoicesPos({ left: 1200, top: 850 }, { width: 552, height: 220 }, { width: 1440, height: 900 }),
    { left: 880, top: 672 },
  );
  // Resize smaller than card size still anchors safely at the top-left margin instead of negative coordinates.
  assert.deepEqual(
    clampQuickChoicesPos({ left: 880, top: 672 }, { width: 552, height: 220 }, { width: 390, height: 200 }),
    { left: 8, top: 8 },
  );

  // Top-dragged card overlapping a top-of-page target (scrollY=0) moves cleanly below the target; non-overlapping cards stay put.
  const topCard = { left: 318, top: 8, right: 870, bottom: 194, width: 552, height: 186 };
  const topTarget = { left: 480, top: 36, right: 720, bottom: 84, width: 240, height: 48 };
  const moved = computeQuickChoicesAvoidancePos(topCard, topTarget, { width: 1200, height: 800 });
  assert.deepEqual(moved, { left: 318, top: 540 });
  assert.equal(
    computeQuickChoicesAvoidancePos(topCard, { left: 40, top: 36, right: 240, bottom: 84, width: 200, height: 48 }, { width: 1200, height: 800 }),
    null,
  );
});

test('anchors use native centering without a card and center above a visible card', async () => {
  let scroll;
  const el = {
    getBoundingClientRect: () => ({ width: 100, height: 80, top: 920 }),
    scrollIntoView: (opts) => { scroll = opts; },
  };
  const doc = { querySelectorAll: () => [], getElementById: () => el, scrollingElement: { scrollHeight: 2000 } };
  const win = {
    innerHeight: 800, scrollY: 100, getComputedStyle: () => ({ visibility: 'visible' }),
    scrollTo: (opts) => { scroll = opts; },
  };
  await locateAnchorInDocument(doc, win, null, 'target');
  assert.equal(scroll.block, 'center');
  await locateAnchorInDocument(doc, win, null, 'target', undefined, { avoidBottomPx: 300 });
  assert.equal(scroll.top, 810);
  assert.equal(scroll.behavior, 'smooth');
  el.parentElement = { scrollHeight: 900, clientHeight: 200 };
  win.getComputedStyle = () => ({ visibility: 'visible', overflowY: 'auto' });
  await locateAnchorInDocument(doc, win, null, 'target', undefined, { avoidBottomPx: 300 });
  assert.equal(scroll.block, 'start');
});

for (const { name, fixed, parentTop, targetTop, expectedTop } of [
  { name: 'deep child in a fixed sidebar', fixed: true, parentTop: 100, targetTop: 830, expectedTop: 100 },
  { name: 'sticky title in an offscreen scroller', fixed: false, parentTop: 1348, targetTop: 1348, expectedTop: 0 },
]) {
  test(`anchor avoidance scrolls a ${name} and reports its destination in the viewport`, async () => {
    const parent = {
      nodeType: 1, scrollHeight: 1200, clientHeight: 200, scrollTop: 0,
      getBoundingClientRect: () => ({ top: parentTop, bottom: parentTop + 200 }),
    };
    let scroll;
    const element = {
      nodeType: 1, parentElement: parent,
      getBoundingClientRect: () => ({ left: 100, top: targetTop, width: 240, height: 48 }),
      scrollIntoView: (opts) => { scroll = opts; },
    };
    const doc = { querySelectorAll: () => [], getElementById: () => element, scrollingElement: { scrollHeight: 3000 } };
    const win = {
      innerHeight: 860, scrollY: 0,
      getComputedStyle: (node) => node === parent
        ? { position: fixed ? 'fixed' : 'static', overflowY: 'auto' }
        : { visibility: 'visible', position: fixed ? 'static' : 'sticky', top: '0px' },
    };
    const { targetRect } = await locateAnchorInDocument(doc, win, null, 'target', undefined, { avoidBottomPx: 300 });
    assert.equal(scroll?.block, 'start');
    assert.deepEqual(targetRect, {
      left: 100, top: expectedTop, right: 340, bottom: expectedTop + 48, width: 240, height: 48,
    });
  });
}

test('releasing extra scroll space removes the bottom anchor tail and permits a fresh lookup', async () => {
  const children = new Set();
  const doc = {
    querySelectorAll: () => [],
    getElementById: () => ({ getBoundingClientRect: () => ({ top: 950, height: 50, width: 100 }) }),
    scrollingElement: { scrollHeight: 1000 },
    documentElement: { appendChild: (el) => children.add(el) },
    createElement: () => ({
      style: {}, setAttribute() {}, get isConnected() { return children.has(this); }, remove() { children.delete(this); },
    }),
  };
  const win = { innerHeight: 800, scrollY: 0, scrollTo() {}, getComputedStyle: () => ({ visibility: 'visible' }) };
  for (let i = 0; i < 2; i++) {
    await locateAnchorInDocument(doc, win, null, '#end', undefined, { avoidBottomPx: 300 });
    assert.equal(children.size, 1);
    releaseAnchorSpace(doc);
    assert.equal(children.size, 0);
  }
});

test('anchor avoidance adapts to freely dragged cards above or below and releases stale bottom scroll tails', async () => {
  assert.deepEqual(computeAnchorAvoidance(null, 900), { avoidTopPx: 0, avoidBottomPx: 0 });
  assert.deepEqual(computeAnchorAvoidance({ top: 600, bottom: 826 }, 900), { avoidTopPx: 0, avoidBottomPx: 312 });
  assert.deepEqual(computeAnchorAvoidance({ top: 16, bottom: 242 }, 900), { avoidTopPx: 254, avoidBottomPx: 0 });

  let scroll;
  const children = new Set();
  const el = {
    getBoundingClientRect: () => ({ width: 100, height: 80, top: 1000 }),
    scrollIntoView: (opts) => { scroll = opts; },
  };
  const doc = {
    querySelectorAll: () => [],
    getElementById: () => el,
    scrollingElement: { scrollHeight: 1100 },
    documentElement: { appendChild: (node) => children.add(node) },
    createElement: () => ({
      style: {}, setAttribute() {}, get isConnected() { return children.has(this); }, remove() { children.delete(this); },
    }),
  };
  const win = {
    innerHeight: 800, scrollY: 0, getComputedStyle: () => ({ visibility: 'visible' }),
    scrollTo: (opts) => { scroll = opts; },
  };
  // Bottom card creates tail when target sits near page bottom
  await locateAnchorInDocument(doc, win, null, 'target', undefined, { avoidBottomPx: 300 });
  assert.equal(children.size, 1);
  // Dragging card to top switches to avoidTopPx: centers in [268, 800] -> targetViewportTop = 494 -> scrollY = 506, and removes stale bottom tail
  const topRes = await locateAnchorInDocument(doc, win, null, 'target', undefined, { avoidTopPx: 268, avoidBottomPx: 0 });
  assert.equal(scroll.top, 506);
  assert.equal(scroll.behavior, 'smooth');
  assert.equal(children.size, 0);
  assert.deepEqual(topRes.targetRect, { left: 0, top: 700, right: 100, bottom: 780, width: 100, height: 80 });
  // Nested scroll container aligns toward end when avoiding a top-docked card
  el.parentElement = { scrollHeight: 900, clientHeight: 200 };
  win.getComputedStyle = () => ({ visibility: 'visible', overflowY: 'auto' });
  await locateAnchorInDocument(doc, win, null, 'target', undefined, { avoidTopPx: 268, avoidBottomPx: 0 });
  assert.equal(scroll.block, 'end');
});

for (const position of ['sticky', 'fixed']) {
  test(`a visible ${position} header keeps its viewport rect on a scrolled page`, async () => {
    const nav = {
      nodeType: 1,
      getBoundingClientRect: () => ({ left: 400, top: 0, width: 400, height: 52 }),
      scrollIntoView: () => assert.fail('visible header must not scroll'),
    };
    const doc = { querySelectorAll: () => [], getElementById: () => nav, scrollingElement: { scrollHeight: 2000 } };
    const win = {
      innerHeight: 800, scrollY: 1200,
      getComputedStyle: () => ({ visibility: 'visible', position, top: '0px' }),
      scrollTo: () => assert.fail('page must not scroll'),
    };
    const { targetRect } = await locateAnchorInDocument(doc, win, null, 'nav', undefined, { avoidTopPx: 270 });
    assert.deepEqual(targetRect, { left: 400, top: 0, right: 800, bottom: 52, width: 400, height: 52 });
  });
}
