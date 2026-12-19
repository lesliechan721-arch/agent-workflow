import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildHtmlReportModel,
  renderHtmlReport,
  terminalTable,
  type HtmlReportModel,
} from '../../src/report/html-report.js';
import type { Grade } from '../../src/grader/index.js';
import type { GradedTrial, TrialMeta } from '../../src/grader/results.js';
import { summarize } from '../../src/metrics/index.js';

const roots: string[] = [];
async function makeTempDir() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eval-html-')));
  roots.push(root);
  return root;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true });
  }
});

function makeMeta(overrides: Partial<TrialMeta> = {}): TrialMeta {
  return {
    caseKey: 'suite::case-1',
    caseExecutionDigest: 'sha256:exec1',
    subjectMaterializationDigest: 'sha256:mat1',
    cellId: 'base__codex',
    attempt: 1,
    driverId: 'codex',
    driverVersion: '0.153.0',
    requestedModel: 'gpt-5',
    observedModel: 'gpt-5',
    isolation: 'strict',
    stopPolicy: { kind: 'turn-complete' },
    stopReason: 'completed',
    effectiveObservability: { toolTrace: 'complete', skillLoadObservability: 'complete' },
    streamComplete: true,
    truncatedByStopPolicy: false,
    timing: { startedAt: '2026-12-15T00:00:00.000Z', durationMs: 12400 },
    executionUsage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.021 },
    status: 'completed',
    cleanupConfirmed: true,
    diagnostics: [],
    ...overrides,
  };
}

function makeGrade(gradeId: string, trials: GradedTrial[], k = 3): Grade {
  const cellIds = [...new Set(trials.map((t) => t.cellId))];
  const caseKeys = [...new Set(trials.map((t) => t.caseKey))];
  return {
    gradeId,
    resolvedJudges: [],
    createdAt: '2026-12-15T00:00:00.000Z',
    summary: summarize(trials, k),
    cells: Object.fromEntries(
      cellIds.map((cellId) => [cellId, summarize(trials.filter((t) => t.cellId === cellId), k)]),
    ),
    trials,
    cases: caseKeys.map((caseKey) => ({
      caseKey,
      title: caseKey.split('::')[1] ?? caseKey,
      prompt: `Prompt for ${caseKey}`,
    })),
  };
}

function extractEmbeddedModel(html: string): HtmlReportModel {
  const match = /<script\s+type="application\/json"\s+id="report-data">([\s\S]*?)<\/script>/u.exec(html);
  expect(match, 'expected <script type="application/json" id="report-data">').not.toBeNull();
  return JSON.parse(match![1]!) as HtmlReportModel;
}

class FakeNode {
  tagName: string;
  children: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<(event: any) => void>>();
  style: Record<string, string> & { setProperty: (k: string, v: string) => void };
  _text = '';
  id = '';
  className = '';
  type = '';
  title = '';
  disabled = false;
  checked = false;
  value = '';
  selected = false;
  hidden = false;
  offsetWidth = 300;
  classList = {
    toggle: (cls: string, force?: boolean) => {
      const set = new Set(this.className.split(/\s+/u).filter(Boolean));
      const add = force === undefined ? !set.has(cls) : Boolean(force);
      if (add) set.add(cls);
      else set.delete(cls);
      this.className = [...set].join(' ');
    },
    contains: (cls: string) => this.className.split(/\s+/u).includes(cls),
  };

  constructor(tag: string, text = '') {
    this.tagName = tag.toUpperCase();
    this._text = text;
    const styleObj: any = {
      setProperty(k: string, v: string) {
        styleObj[k] = v;
      },
    };
    this.style = styleObj;
  }

  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }

  get textContent(): string {
    if (this.tagName === '#TEXT') return this._text;
    return this._text + this.children.map((c) => c.textContent).join('');
  }

  set textContent(value: string) {
    this.children = [];
    this._text = String(value);
  }

  appendChild(child: FakeNode): FakeNode {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = String(value);
  }

  getAttribute(name: string): string | null {
    if (name === 'id' && this.id) return this.id;
    if (name === 'class' && this.className) return this.className;
    return this.attrs.get(name) ?? null;
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  contains(other: FakeNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  focus(): void {}

  getBoundingClientRect() {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }

  matches(selector: string): boolean {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('[') && selector.endsWith(']')) {
      const inner = selector.slice(1, -1);
      const eq = inner.indexOf('=');
      if (eq === -1) return this.getAttribute(inner) !== null;
      const key = inner.slice(0, eq);
      const val = inner.slice(eq + 1).replace(/^["']|["']$/gu, '');
      return this.getAttribute(key) === val;
    }
    return this.tagName === selector.toUpperCase();
  }

  closest(selector: string): FakeNode | null {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeNode[] {
    const out: FakeNode[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function mountReportDom(html: string) {
  const dataMatch = /<script\s+type="application\/json"\s+id="report-data">([\s\S]*?)<\/script>/u.exec(html);
  expect(dataMatch).not.toBeNull();
  const scripts = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gu)];
  const jsScript = scripts.find((m) => !m[0].includes('application/json'));
  expect(jsScript).toBeDefined();

  const root = new FakeNode('body');
  const ids = [
    'app',
    'brand-meta',
    'regrade-select',
    'footer-left',
    'footer-right',
    'host-popover',
    'host-popover-title',
    'host-popover-text',
    'host-popover-close',
    'drawer',
    'drawer-backdrop',
    'drawer-title',
    'drawer-sub',
    'drawer-body',
    'drawer-close',
  ];
  for (const id of ids) {
    const node = new FakeNode(id === 'regrade-select' ? 'select' : 'div');
    node.id = id;
    if (id === 'host-popover' || id === 'drawer' || id === 'drawer-backdrop') node.hidden = true;
    root.appendChild(node);
  }
  const dataEl = new FakeNode('script');
  dataEl.id = 'report-data';
  dataEl.textContent = dataMatch![1]!;
  root.appendChild(dataEl);

  const docListeners = new Map<string, Array<(event: any) => void>>();
  const document = {
    getElementById(id: string) {
      return root.querySelector('#' + id);
    },
    createElement(tag: string) {
      return new FakeNode(tag);
    },
    createElementNS(_ns: string, tag: string) {
      return new FakeNode(tag);
    },
    createTextNode(text: string) {
      return new FakeNode('#TEXT', text);
    },
    contains(node: FakeNode | null) {
      return root.contains(node);
    },
    addEventListener(type: string, listener: (event: any) => void) {
      const list = docListeners.get(type) ?? [];
      list.push(listener);
      docListeners.set(type, list);
    },
  };

  const sandbox = {
    document,
    window: { innerWidth: 1440, innerHeight: 900 },
    console,
  };
  vm.runInNewContext(jsScript![1]!, sandbox);

  const dispatch = (node: FakeNode, type: string) => {
    const event = { target: node, stopPropagation() {} };
    for (const fn of node.listeners.get(type) ?? []) fn(event);
    for (const fn of docListeners.get(type) ?? []) fn(event);
  };

  return {
    root,
    document,
    click(node: FakeNode) {
      dispatch(node, 'click');
    },
    change(node: FakeNode) {
      dispatch(node, 'change');
    },
  };
}

describe('r2 Variant A HTML report', () => {
  it('escapes script breakout and XSS payloads in embedded JSON and uses zero innerHTML in client code', () => {
    const xssPayload = '</script><img src=x onerror=alert(1)>&\u2028\u2029';
    const trial: GradedTrial = {
      caseKey: 'sec::xss-case',
      cellId: 'base__codex',
      attempt: 1,
      trialPath: 'trials/sec__xss-case__00000001/base__codex/attempt-1',
      gradingDigest: 'sha256:g1',
      status: 'failed',
      checks: [
        {
          id: 'rubric-xss',
          kind: 'judge-rubric',
          required: true,
          checkDigest: 'sha256:c1',
          status: 'fail',
          score: 1,
          evidence: `Candidate output: ${xssPayload}`,
          diagnostic: xssPayload,
        },
      ],
      meta: makeMeta({
        caseKey: 'sec::xss-case',
        diagnostics: [`diag ${xssPayload}`],
      }),
    };
    const grade = makeGrade('v1', [trial], 1);
    grade.cases[0]!.title = `标题 ${xssPayload}`;

    const model: HtmlReportModel = {
      runName: `run-${xssPayload}`,
      gradeId: 'v1',
      availableGrades: ['v1'],
      columns: [
        {
          id: 'base__codex',
          label: `Codex ${xssPayload}`,
          variant: 'base',
          target: 'codex',
          driver: 'codex',
          model: 'gpt-5',
          platform: 'codex',
        },
      ],
      grades: [grade],
      evidence: {
        [trial.trialPath!]: {
          trajectory: {
            text: JSON.stringify({ type: 'user_turn', text: xssPayload, turnIndex: 1 }) + '\n',
            path: 'trials/sec__xss-case__00000001/base__codex/attempt-1/trajectory.jsonl',
            truncated: false,
            bytes: 120,
          },
          diff: {
            text: `--- a/file.txt\n+++ b/file.txt\n@@ -1,1 +1,1 @@\n+${xssPayload}\n`,
            path: 'trials/sec__xss-case__00000001/base__codex/attempt-1/workspace-diff.patch',
            truncated: false,
            bytes: 120,
          },
          finalOutput: {
            text: xssPayload,
            path: 'trials/sec__xss-case__00000001/base__codex/attempt-1/final-output.md',
            truncated: false,
            bytes: 40,
          },
        },
      },
    };

    const html = renderHtmlReport(model);
    // Must not contain raw unescaped payload or script breakout
    expect(html).not.toContain('</script><img');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).not.toContain('\u2028');
    expect(html).not.toContain('\u2029');

    // Must not contain prototype-only chrome or variant switchers
    expect(html).not.toContain('一次性原型');
    expect(html).not.toContain('变体 B');
    expect(html).not.toContain('variant-switch');

    // Inline script must never use innerHTML and must be syntactically valid JS
    const scripts = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gu)];
    const jsScript = scripts.find((m) => !m[0].includes('application/json'));
    expect(jsScript).toBeDefined();
    expect(jsScript![1]).not.toMatch(/\.innerHTML\b/);
    expect(() => new Function(jsScript![1]!)).not.toThrow();

    // Round-trip embedded JSON must preserve exact untrusted text safely
    const parsed = extractEmbeddedModel(html);
    expect(parsed.runName).toBe(`run-${xssPayload}`);
    expect(parsed.grades[0]!.cases[0]!.title).toBe(`标题 ${xssPayload}`);
    expect(parsed.evidence[trial.trialPath!]!.diff.text).toContain(xssPayload);
  });

  it('truncates Diff and trajectory inline files at 64 KiB with local relative path in buildHtmlReportModel', async () => {
    const root = await makeTempDir();
    const runDir = path.join(root, 'eval-run');
    const trialRel = 'trials/s__c__11111111/v1__t1/attempt-1';
    const trialDir = path.join(runDir, trialRel);
    await fs.mkdir(trialDir, { recursive: true });
    await fs.mkdir(path.join(runDir, 'grades', 'v1'), { recursive: true });

    const bigDiff = '--- a/big.txt\n+++ b/big.txt\n@@ -0,0 +1,2000 @@\n' + '+line-of-text-0123456789\n'.repeat(4000);
    const bigTrajectory = (JSON.stringify({ type: 'text_delta', text: 'x'.repeat(100), turnIndex: 1 }) + '\n').repeat(700);
    expect(Buffer.byteLength(bigDiff, 'utf8')).toBeGreaterThan(65536);
    expect(Buffer.byteLength(bigTrajectory, 'utf8')).toBeGreaterThan(65536);

    await fs.writeFile(path.join(trialDir, 'workspace-diff.patch'), bigDiff);
    await fs.writeFile(path.join(trialDir, 'trajectory.jsonl'), bigTrajectory);
    await fs.writeFile(path.join(trialDir, 'final-output.md'), 'short output');

    const trial: GradedTrial = {
      caseKey: 's::c',
      cellId: 'v1__t1',
      attempt: 1,
      trialPath: trialRel,
      gradingDigest: 'sha256:g1',
      status: 'passed',
      checks: [
        { id: 'c1', kind: 'file-match', required: true, checkDigest: 'sha256:d1', status: 'pass' },
      ],
      meta: makeMeta({ caseKey: 's::c', cellId: 'v1__t1', attempt: 1 }),
    };
    const grade = makeGrade('v1', [trial], 1);

    await fs.writeFile(
      path.join(runDir, 'plan.snapshot.json'),
      JSON.stringify({
        schemaVersion: 'aw.eval-plan.v1',
        suite: ['s.json'],
        variants: [{ id: 'v1', label: 'Base', subject: { kind: 'none' } }],
        targets: [{ id: 't1', label: 'Codex', materializationPlatform: 'codex', agent: { driver: 'codex', model: 'gpt-5' } }],
        cells: [{ id: 'v1__t1', variant: 'v1', target: 't1' }],
        trials: 1,
      }),
    );
    await fs.writeFile(path.join(runDir, 'grades', 'v1', 'grade.json'), JSON.stringify(grade));

    const htmlOut = path.join(root, 'out', 'report.html');
    const model = await buildHtmlReportModel(runDir, { grade: 'v1', html: htmlOut });
    const ev = model.evidence[trialRel]!;
    expect(ev.diff.truncated).toBe(true);
    expect(Buffer.byteLength(ev.diff.text, 'utf8')).toBeLessThanOrEqual(65536);
    expect(ev.diff.bytes).toBe(Buffer.byteLength(bigDiff, 'utf8'));
    expect(ev.diff.path).toBe('../eval-run/' + trialRel + '/workspace-diff.patch');

    expect(ev.trajectory.truncated).toBe(true);
    expect(Buffer.byteLength(ev.trajectory.text, 'utf8')).toBeLessThanOrEqual(65536);
    expect(ev.trajectory.path).toBe('../eval-run/' + trialRel + '/trajectory.jsonl');

    expect(ev.finalOutput.truncated).toBe(false);
    expect(ev.finalOutput.text).toBe('short output');

    const html = renderHtmlReport(model);
    expect(html).toContain('64 KiB');
    expect(html).toContain('../eval-run/' + trialRel + '/workspace-diff.patch');
  });

  it('hides A/B blind comparison button when no comparisons exist and embeds multi-grade regrade & empty-sample pass@k/pass^k data', async () => {
    const root = await makeTempDir();
    const runDir = path.join(root, 'multi-grade-run');
    const t1Path = 'trials/s__c1__11111111/base__codex/attempt-1';
    const t2Path = 'trials/s__c1__11111111/base__codex/attempt-2';
    const t3Path = 'trials/s__c1__11111111/base__codex/attempt-3';

    for (const rel of [t1Path, t2Path, t3Path]) {
      const dir = path.join(runDir, rel);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'workspace-diff.patch'), '');
      await fs.writeFile(path.join(dir, 'trajectory.jsonl'), '');
      await fs.writeFile(path.join(dir, 'final-output.md'), 'ok');
    }
    await fs.mkdir(path.join(runDir, 'grades', 'v1'), { recursive: true });
    await fs.mkdir(path.join(runDir, 'grades', 'v2'), { recursive: true });

    // k = 3, but attempt-3 is unscored -> valid n = 2 < k = 3 -> pass@3 and pass^3 are null!
    // In v2, attempt-1 flips from passed -> failed (regrade flip).
    const v1Trials: GradedTrial[] = [
      {
        caseKey: 's::c1',
        cellId: 'base__codex',
        attempt: 1,
        trialPath: t1Path,
        gradingDigest: 'sha256:g1',
        status: 'passed',
        checks: [{ id: 'rubric', kind: 'judge-rubric', required: true, checkDigest: 'sha256:r1', status: 'pass', score: 4, evidence: 'passed v1' }],
        meta: makeMeta({ caseKey: 's::c1', cellId: 'base__codex', attempt: 1, isolation: 'host-shared', diagnostics: ['host-shared: shared auth'] }),
      },
      {
        caseKey: 's::c1',
        cellId: 'base__codex',
        attempt: 2,
        trialPath: t2Path,
        gradingDigest: 'sha256:g1',
        status: 'passed',
        checks: [{ id: 'rubric', kind: 'judge-rubric', required: true, checkDigest: 'sha256:r1', status: 'pass', score: 5, evidence: 'passed v1' }],
        meta: makeMeta({ caseKey: 's::c1', cellId: 'base__codex', attempt: 2, isolation: 'host-shared' }),
      },
      {
        caseKey: 's::c1',
        cellId: 'base__codex',
        attempt: 3,
        trialPath: t3Path,
        gradingDigest: 'sha256:g1',
        status: 'unscored',
        code: 'observabilityGap',
        checks: [{ id: 'trig', kind: 'trigger-loaded', required: true, checkDigest: 'sha256:t1', status: 'unscored', code: 'observabilityGap' }],
        meta: makeMeta({ caseKey: 's::c1', cellId: 'base__codex', attempt: 3, isolation: 'host-shared', streamComplete: false }),
      },
    ];
    const v2Trials: GradedTrial[] = [
      {
        ...v1Trials[0]!,
        gradingDigest: 'sha256:g2',
        status: 'failed',
        checks: [{ id: 'rubric', kind: 'judge-rubric', required: true, checkDigest: 'sha256:r2', status: 'fail', score: 2, evidence: 'stricter v2 failed' }],
      },
      v1Trials[1]!,
      v1Trials[2]!,
    ];

    v1Trials[0].meta!.usage = { userSimulator: { costUsd: 0.012 } };
    v1Trials[0].checks[0].usage = { costUsd: 0.006 };
    const v1 = makeGrade('v1', v1Trials, 3);
    const v2 = makeGrade('v2', v2Trials, 3);
    const agent = { driver: 'pi', model: 'reviewer', effort: 'low' } as const;
    v2.resolvedJudges = [{ source: 'check', agent }];
    v2Trials[0].meta = makeMeta({ caseKey: 's::c1', requestedEffort: 'high', isolation: 'host-shared' });
    v2Trials[0].checks[0].resolvedJudge = agent;
    v2Trials[0].checks.push({
      kind: 'judge-rubric', id: 'optional', required: false, checkDigest: 'sha256:r3',
      status: 'error', code: 'judgeFailed', diagnostic: 'provider refused [REDACTED]', resolvedJudge: agent,
    });
    // Verify our fixture indeed has null pass@3 / pass^3 because n=2 < k=3
    expect(v1.cells['base__codex']!.cases[0]!.passAtK).toBeNull();
    expect(v1.cells['base__codex']!.cases[0]!.passPowerK).toBeNull();

    await fs.writeFile(
      path.join(runDir, 'plan.snapshot.json'),
      JSON.stringify({
        schemaVersion: 'aw.eval-plan.v1',
        suite: ['s.json'],
        variants: [{ id: 'base', label: 'Base', subject: { kind: 'none' } }],
        targets: [{ id: 'codex', label: 'Codex', materializationPlatform: 'codex', agent: { driver: 'codex', model: 'gpt-5', effort: 'high' } }],
        cells: [{ id: 'base__codex', variant: 'base', target: 'codex' }],
        trials: 3,
      }),
    );
    await fs.writeFile(path.join(runDir, 'grades', 'v1', 'grade.json'), JSON.stringify({ ...v1, resolvedJudges: undefined }));
    await fs.writeFile(path.join(runDir, 'grades', 'v2', 'grade.json'), JSON.stringify(v2));

    const model = await buildHtmlReportModel(runDir, { grade: 'v2', compareGrade: 'v1' });
    expect(model.gradeId).toBe('v2');
    expect.soft(terminalTable(model.grades[0])).toContain('gpt-5@high');
    expect.soft(terminalTable(model.grades[0])).toContain('pi:reviewer@low');
    expect(terminalTable(model.grades[1])).not.toContain('reviewer');
    expect(model.compareGradeId).toBe('v1');
    expect(model.grades.map((g) => g.gradeId)).toEqual(['v2', 'v1']);
    expect(model.comparisons).toEqual([]);

    const html = renderHtmlReport(model);
    const embedded = extractEmbeddedModel(html);
    expect(embedded.compareGradeId).toBe('v1');
    expect(embedded.grades).toHaveLength(2);
    expect(embedded.grades[0]!.cells['base__codex']!.cases[0]!.passAtK).toBeNull();

    // Execute client script and assert actual rendered DOM behavior
    const dom = mountReportDom(html);
    expect(dom.document.getElementById('open-blind-drawer')).toBeNull();
    const cellBtn = dom.root.querySelector('.matrix-cell-btn')!;
    expect(cellBtn).not.toBeNull();
    expect(cellBtn.textContent).toContain('改判');
    expect.soft(dom.document.getElementById('app')!.textContent).toContain('gpt-5@high');
    expect.soft(dom.document.getElementById('brand-meta')!.textContent).toContain('pi:reviewer@low');
    dom.click(cellBtn);
    const details = dom.document.getElementById('drawer-body')!.textContent;
    expect.soft(details).toContain('pi:reviewer@low');
    expect.soft(details).toContain('provider refused [REDACTED]');
    expect.soft(details).toContain('gpt-5@high');
    dom.click(dom.document.getElementById('drawer-close')!);
    expect(dom.root.querySelector('.host-trigger')).not.toBeNull();

    // Switch metric to passAtK -> renders "样本不足" because valid n=2 < k=3
    const passAtKBtn = dom.root.querySelector('[data-metric="passAtK"]')!;
    dom.click(passAtKBtn);
    expect(dom.root.querySelector('.matrix-cell-btn')!.textContent).toContain('样本不足');
    const select = dom.document.getElementById('regrade-select')!;
    select.value = 'v1';
    dom.change(select);
    dom.click(dom.root.querySelector('[data-metric="cost"]')!);
    const cost = dom.root.querySelector('.matrix-cell-btn')!;
    expect(cost.textContent).toMatch(/被测.*0\.021.*模拟用户.*0\.004.*评判.*0\.002/);
    dom.click(cost);
    dom.click(dom.root.querySelector('[data-pick-trial="0"]')!);
    expect(dom.root.querySelector('.trial-meta')!.textContent).toMatch(/被测.*0\.021.*模拟用户.*0\.012.*评判.*0\.006/);
    expect(dom.document.getElementById('brand-meta')!.textContent).not.toContain('reviewer');
  });

  it('ignores stray comparisons/pairs.json and renders zero-valid-sample grades without error', async () => {
    const root = await makeTempDir();
    const runDir = path.join(root, 'wave1-ignore-pairs-run');
    const trialRel = 'trials/s__c1__11111111/a__codex/attempt-1';
    await fs.mkdir(path.join(runDir, trialRel), { recursive: true });
    await fs.writeFile(path.join(runDir, trialRel, 'workspace-diff.patch'), '');
    await fs.writeFile(path.join(runDir, trialRel, 'trajectory.jsonl'), '');
    await fs.writeFile(path.join(runDir, trialRel, 'final-output.md'), '');
    await fs.mkdir(path.join(runDir, 'grades', 'v1'), { recursive: true });
    await fs.mkdir(path.join(runDir, 'comparisons', 'cmp-1'), { recursive: true });

    const errorTrial: GradedTrial = {
      caseKey: 's::c1',
      cellId: 'a__codex',
      attempt: 1,
      trialPath: trialRel,
      gradingDigest: 'sha256:g1',
      status: 'error',
      code: 'timeout',
      checks: [],
      meta: makeMeta({ caseKey: 's::c1', cellId: 'a__codex', attempt: 1, status: 'error', diagnostics: ['timeout'] }),
    };
    const grade = makeGrade('v1', [errorTrial], 2);
    expect(grade.cells['a__codex']!.validPassRate).toBeNull();
    expect(grade.cells['a__codex']!.passAtK).toBeNull();
    expect(grade.cells['a__codex']!.passPowerK).toBeNull();

    await fs.writeFile(
      path.join(runDir, 'plan.snapshot.json'),
      JSON.stringify({
        schemaVersion: 'aw.eval-plan.v1',
        suite: ['s.json'],
        variants: [{ id: 'a', label: 'A', subject: { kind: 'none' } }],
        targets: [{ id: 'codex', label: 'Codex', materializationPlatform: 'codex', agent: { driver: 'codex' } }],
        cells: [{ id: 'a__codex', variant: 'a', target: 'codex' }],
        trials: 2,
      }),
    );
    await fs.writeFile(path.join(runDir, 'grades', 'v1', 'grade.json'), JSON.stringify(grade));
    await fs.writeFile(
      path.join(runDir, 'comparisons', 'cmp-1', 'pairs.json'),
      JSON.stringify([{ id: 'p1', caseKey: 's::c1', winner: 'A', summary: 'stale', sideA: { cellId: 'a__codex', snippet: 'A' }, sideB: { cellId: 'a__codex', snippet: 'B' } }]),
    );

    const model = await buildHtmlReportModel(runDir, { grade: 'v1' });
    expect(model.comparisons).toEqual([]);
    const html = renderHtmlReport(model);
    const embedded = extractEmbeddedModel(html);
    expect(embedded.comparisons).toEqual([]);
    expect(embedded.grades[0]!.cells['a__codex']!.validPassRate).toBeNull();

    const dom = mountReportDom(html);
    expect(dom.document.getElementById('open-blind-drawer')).toBeNull();
    expect(dom.root.querySelector('.a-score-val')!.textContent).toBe('—');
    expect(dom.root.querySelector('.matrix-cell-btn')!.textContent).toContain('1出错');
  });

  it('never hides 199/200 (1 failed) behind quiet 100% and keeps it visible under "只看问题"', () => {
    const failingTrials: GradedTrial[] = Array.from({ length: 200 }, (_, i) => ({
      caseKey: 's1::almost-pass',
      cellId: 'cell1',
      attempt: i + 1,
      gradingDigest: 'sha256:' + '0'.repeat(64),
      status: i < 199 ? 'passed' : 'failed',
      checks: [
        {
          id: 'check-1',
          kind: 'file-match',
          required: true,
          checkDigest: 'sha256:c1',
          status: i < 199 ? 'pass' : 'fail',
        },
      ],
    }));
    const cleanTrials: GradedTrial[] = Array.from({ length: 200 }, (_, i) => ({
      caseKey: 's1::clean-pass',
      cellId: 'cell1',
      attempt: i + 1,
      gradingDigest: 'sha256:' + '1'.repeat(64),
      status: 'passed',
      checks: [{ id: 'check-1', kind: 'file-match', required: true, checkDigest: 'sha256:c1', status: 'pass' }],
    }));
    const grade = makeGrade('v1', [...failingTrials, ...cleanTrials], 200);
    const html = renderHtmlReport({
      runName: 'round-test',
      gradeId: 'v1',
      availableGrades: ['v1'],
      columns: [{ id: 'cell1', label: 'Cell 1', variant: 'v', target: 't', driver: 'codex', platform: 'codex' }],
      grades: [grade],
      evidence: {},
      comparisons: [],
    });

    const dom = mountReportDom(html);
    expect(dom.root.querySelector('.a-score-val')!.textContent).toBe('99%');

    const failBtn = dom.root.querySelector('[data-open-cell="s1::almost-pass"]')!;
    const cleanBtn = dom.root.querySelector('[data-open-cell="s1::clean-pass"]')!;
    expect(failBtn.classList.contains('cell-quiet')).toBe(false);
    expect(failBtn.classList.contains('cell-fail')).toBe(true);
    expect(failBtn.querySelector('.cell-main')!.textContent).toBe('99%');
    expect(failBtn.querySelector('.cell-tag')!.textContent).toBe('1未过');

    expect(cleanBtn.classList.contains('cell-quiet')).toBe(true);
    expect(cleanBtn.querySelector('.cell-main')!.textContent).toBe('100%');

    // Toggle "只看问题" -> clean 200/200 case is hidden, 199/200 failing case stays visible
    const toggle = dom.document.getElementById('only-issues-toggle')!;
    toggle.checked = true;
    dom.change(toggle);
    expect(dom.root.querySelector('[data-open-cell="s1::almost-pass"]')).not.toBeNull();
    expect(dom.root.querySelector('[data-open-cell="s1::clean-pass"]')).toBeNull();
    expect(dom.root.querySelector('.matrix-empty-td')).toBeNull();
  });

  it('renders a compact "非受限" badge in drawer check details for unrestricted judge-rubric checks only', () => {
    const trials: GradedTrial[] = [
      {
        caseKey: 's1::unrestricted-fail',
        cellId: 'cell1',
        attempt: 1,
        gradingDigest: 'sha256:g1',
        status: 'failed',
        checks: [
          {
            id: 'rubric-fail',
            kind: 'judge-rubric',
            required: true,
            checkDigest: 'sha256:r1',
            status: 'fail',
            score: 1,
            evidence: 'advisory judge rejected',
            unrestricted: true,
          },
        ],
      },
      {
        caseKey: 's1::unrestricted-pass',
        cellId: 'cell1',
        attempt: 1,
        gradingDigest: 'sha256:g2',
        status: 'passed',
        checks: [
          {
            id: 'rubric-pass',
            kind: 'judge-rubric',
            required: true,
            checkDigest: 'sha256:r2',
            status: 'pass',
            score: 5,
            evidence: 'advisory judge accepted',
            unrestricted: true,
          },
        ],
      },
      {
        caseKey: 's1::restricted-fail',
        cellId: 'cell1',
        attempt: 1,
        gradingDigest: 'sha256:g3',
        status: 'failed',
        checks: [
          {
            id: 'rubric-safe',
            kind: 'judge-rubric',
            required: true,
            checkDigest: 'sha256:r3',
            status: 'fail',
            score: 1,
            evidence: 'zero-tool judge rejected',
          },
        ],
      },
    ];
    const html = renderHtmlReport({
      runName: 'unrestricted-test',
      gradeId: 'v1',
      availableGrades: ['v1'],
      columns: [{ id: 'cell1', label: 'Cell 1', variant: 'v', target: 't', driver: 'acp', platform: 'codex' }],
      grades: [makeGrade('v1', trials, 1)],
      evidence: {},
      comparisons: [],
    });

    const dom = mountReportDom(html);
    const drawerBody = dom.document.getElementById('drawer-body')!;

    dom.click(dom.root.querySelector('[data-open-cell="s1::unrestricted-fail"]')!);
    const failBadges = drawerBody.querySelectorAll('.unrestricted-badge');
    expect(failBadges).toHaveLength(1);
    expect(failBadges[0]!.textContent).toBe('非受限');

    dom.click(dom.root.querySelector('[data-open-cell="s1::unrestricted-pass"]')!);
    const passBadges = drawerBody.querySelectorAll('.unrestricted-badge');
    expect(passBadges.length).toBeGreaterThanOrEqual(2);
    expect(passBadges.every((b) => b.textContent === '非受限')).toBe(true);

    dom.click(dom.root.querySelector('[data-open-cell="s1::restricted-fail"]')!);
    expect(drawerBody.querySelectorAll('.unrestricted-badge')).toHaveLength(0);
  });
});

it('shows bias and order details, reveals wins by real source only on request, and omits controls from blind exports', () => {
  const a = { cellId: 'same', label: 'Old · Same', snippet: '<first>' };
  const b = { cellId: 'same', label: 'New · Same', snippet: 'second' };
  const summary = {
    totalPairs: 3, validPairs: 3, ties: 1, positionBiasCount: 1, errorPairs: 0, decisivePairs: 2, skippedPairs: 0,
    skippedCases: [], unmatchedCases: [], warnings: [], resolvedJudge: { driver: 'pi' }, usage: {},
  } as const;
  const pair = {
    id: '1', caseKey: 's::c', winner: 'A', winnerText: '甲胜', summary: '正序 first，反序 second',
    positionBiasDetected: false, revealable: true, sideA: a, sideB: b,
  } as const;
  const model = {
    mode: 'compare-only', blindOnly: false, compareTitle: 'A/B 双盲对比', summary,
    comparisons: [pair, { ...pair, id: '2', winner: 'B', sideA: b, sideB: a },
      { ...pair, id: '3', winner: 'tie', winnerText: '平局', positionBiasDetected: true }],
  } as const;
  const dom = mountReportDom(renderHtmlReport(model));
  const app = dom.document.getElementById('app')!;
  expect(app.textContent).toMatch(/位置偏差/);
  expect(app.textContent).toMatch(/正序.*反序/);
  expect(app.textContent).not.toContain('Old');
  dom.click(app.querySelector('[data-reveal-pair]')!);
  expect(app.textContent).toContain('Old · Same');
  dom.click(app.querySelector('#reveal-all-blind')!);
  expect(app.textContent).toMatch(/Old · Same.*2 胜.*0 负.*1 平/);
  dom.click(app.querySelector('#reveal-all-blind')!);
  expect(app.textContent).not.toContain('Old');
  const matrix = mountReportDom(renderHtmlReport({
    runName: 'test', gradeId: 'v1', availableGrades: ['v1'], columns: [], grades: [makeGrade('v1', [])],
    evidence: {}, comparisons: model.comparisons,
  }));
  matrix.click(matrix.root.querySelector('#open-blind-drawer')!);
  const drawer = matrix.root.querySelector('#drawer-body')!;
  expect(drawer.textContent).not.toContain('Old');
  matrix.click(drawer.querySelector('#reveal-all-blind')!);
  expect(drawer.textContent).toMatch(/Old · Same.*2 胜.*0 负.*1 平/);
  const blind = { ...model, blindOnly: true, comparisons: [{
    ...pair, revealable: false, sideA: { snippet: a.snippet }, sideB: { snippet: b.snippet },
  }] } as const;
  const html = renderHtmlReport(blind);
  expect(html).not.toMatch(/揭晓来源|runName|gradeId|availableGrades|columns|grades|evidence|revealMap|cellId|runLabel|label/);
  expect(html).toContain('纯盲导出模式');
  expect(mountReportDom(html).root.querySelector('.blind-card')!.textContent).toContain('<first>');
  expect(() => renderHtmlReport({ ...blind, comparisons: [pair] })).toThrow();
  const malformed = JSON.parse(JSON.stringify(blind));
  delete malformed.mode;
  expect(() => renderHtmlReport(malformed)).toThrow();
});

it('renders user_simulator_stop events and multi-turn user source metadata in the trajectory drawer', () => {
  const trajectory = [
    JSON.stringify({ type: 'user_turn', turnIndex: 1, text: '初始问题' }),
    JSON.stringify({ type: 'turn_end', turnIndex: 1, finalText: '先确认第一项。', stopReason: 'completed' }),
    JSON.stringify({
      type: 'user_turn',
      turnIndex: 2,
      source: 'scripted',
      branchIndex: 0,
      text: '按分支 1 回复',
    }),
    JSON.stringify({ type: 'turn_end', turnIndex: 2, finalText: '继续确认。', stopReason: 'completed' }),
    JSON.stringify({
      type: 'user_turn',
      turnIndex: 3,
      source: 'scripted',
      branchIndex: 'default',
      text: '走默认回退',
    }),
    JSON.stringify({ type: 'turn_end', turnIndex: 3, finalText: '再确认细节。', stopReason: 'completed' }),
    JSON.stringify({
      type: 'user_turn',
      turnIndex: 4,
      source: 'simulated-user',
      text: '只读且不落盘',
      simulatorReason: '按 persona 补充约束',
    }),
    JSON.stringify({ type: 'turn_end', turnIndex: 4, finalText: '已记录全部结论。', stopReason: 'completed' }),
    JSON.stringify({
      type: 'user_simulator_stop',
      turnIndex: 4,
      simulatorReason: '目标已完整收敛，无需继续追问',
    }),
  ].join('\n');

  const trialPath = 'trials/suite__multi/cell1/attempt-1';
  const trial: GradedTrial = {
    caseKey: 'suite::multi',
    cellId: 'cell1',
    attempt: 1,
    trialPath,
    gradingDigest: 'sha256:m1',
    status: 'passed',
    meta: makeMeta({ caseKey: 'suite::multi', cellId: 'cell1' }),
    checks: [{ id: 'c1', kind: 'file-match', required: true, checkDigest: 'sha256:c1', status: 'pass' }],
  };
  const html = renderHtmlReport({
    runName: 'sim-stop-test',
    gradeId: 'v1',
    availableGrades: ['v1'],
    columns: [{ id: 'cell1', label: 'Cell 1', variant: 'v', target: 't', driver: 'codex', platform: 'codex' }],
    grades: [makeGrade('v1', [trial], 1)],
    evidence: {
      [trialPath]: {
        trajectory: { text: trajectory, truncated: false, bytes: Buffer.byteLength(trajectory), path: 'trajectory.jsonl' },
        finalOutput: { text: '已记录全部结论。', truncated: false, bytes: 24, path: 'final-output.md' },
      },
    },
    comparisons: [],
  });

  const dom = mountReportDom(html);
  dom.click(dom.root.querySelector('[data-open-cell="suite::multi"]')!);
  const drawerBody = dom.document.getElementById('drawer-body')!;
  const items = drawerBody.querySelectorAll('.turn-item');
  const texts = items.map((node) => node.textContent);

  expect(texts.some((t) => t.includes('第 2 轮 · 用户（脚本 · 分支 #1）') && t.includes('按分支 1 回复'))).toBe(true);
  expect(texts.some((t) => t.includes('第 3 轮 · 用户（脚本 · 默认分支）') && t.includes('走默认回退'))).toBe(true);
  expect(texts.some((t) => t.includes('第 4 轮 · 用户（模拟用户）') && t.includes('模拟原因：按 persona 补充约束'))).toBe(true);
  expect(texts.some((t) => t.includes('模拟用户停止 · 第 4 轮') && t.includes('目标已完整收敛，无需继续追问'))).toBe(true);
});
