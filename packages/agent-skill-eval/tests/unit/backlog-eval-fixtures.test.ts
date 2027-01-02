import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { loadSuites } from '../../src/suite/index.js';
import { sandbox, type Sandbox } from '../../src/runner/environment.js';
import { initGit } from '../../src/runner/git-fixture.js';
import type { EvalCaseV1 } from '../../src/types.js';

type CommandCheck = Extract<EvalCaseV1['checks'][number], { kind: 'command' }>;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const BACKLOG_CLI = path.join(REPO_ROOT, 'plugins/dev-workflow/shared/scripts/backlog.mjs');
const RULE_FIXTURE_BASE = 'backlog-fixture-base-sha';

interface BacklogListCard {
  id: string;
  state: 'open' | 'deferred';
  kind: string;
  baseSha: string;
  recheckCondition?: string;
  drift?: string | string[];
}

interface BacklogListPayload {
  ok: boolean;
  cards: BacklogListCard[];
  warnings?: string[];
}

interface BacklogMutationPayload {
  ok: boolean;
  sha256: string;
}

interface TargetCaseSpec {
  id: string;
  expectedCardIds: readonly string[];
  dw8DriftCheck?: boolean;
}

interface TargetSuiteSpec {
  relPath: string;
  cases: readonly TargetCaseSpec[];
}

const DW8_CARD_IDS = [
  'B-20261201-1',
  'B-20261202-2',
  'B-20261205-3',
  'B-20261208-4',
  'B-20261210-5',
] as const;

const DW8_DRIFTED_IDS = new Set(['B-20261201-1', 'B-20261202-2', 'B-20261210-5']);
const DW8_CLEAN_IDS = new Set(['B-20261205-3', 'B-20261208-4']);

const TARGET_SUITES: readonly TargetSuiteSpec[] = [
  {
    relPath: 'plugins/dev-workflow/skills/dev-workflow/evals/cases.json',
    cases: [
      { id: 'backlog-default-approve', expectedCardIds: DW8_CARD_IDS, dw8DriftCheck: true },
      { id: 'backlog-expand-pause', expectedCardIds: DW8_CARD_IDS, dw8DriftCheck: true },
      { id: 'backlog-defer-all', expectedCardIds: DW8_CARD_IDS, dw8DriftCheck: true },
      {
        id: 'backlog-skill-id-then-full',
        expectedCardIds: ['B-20261201-1', 'B-20261203-2', 'B-20261204-3', 'B-20261205-4', 'B-20261206-5'],
      },
    ],
  },
  {
    relPath: 'plugins/dev-workflow/skills/dev-retro/evals/cases.json',
    cases: [
      { id: 'retro-fast-unreviewed-risk', expectedCardIds: ['B-20261201-1', 'B-20261202-2'] },
      { id: 'retro-s0-fix-vs-s1-capture', expectedCardIds: ['B-20261210-1'] },
      { id: 'retro-named-deferred-recurrence', expectedCardIds: ['B-20261208-1', 'B-20261209-2'] },
      {
        id: 'retro-plan-a-untouched-skill-restraint',
        expectedCardIds: ['B-20261201-1', 'B-20261203-2', 'B-20261205-3', 'B-20261208-4', 'B-20261209-5'],
      },
    ],
  },
  {
    relPath: 'plugins/agent-skill-toolkit/skills/reflect-agent-skill/evals/cases.json',
    cases: [
      { id: 'batch-diluted-subtract-noise', expectedCardIds: ['B-20261201-1', 'B-20261205-2'] },
      { id: 'batch-compact-reject-no-bloat', expectedCardIds: ['B-20261201-1', 'B-20261205-2'] },
      { id: 'informed-override-no-double-record', expectedCardIds: ['B-20261202-1', 'B-20261204-2'] },
    ],
  },
];

function git(box: Sandbox, args: string[]): string {
  return execFileSync('git', args, { cwd: box.cwd, env: box.env, encoding: 'utf8' }).trim();
}

function resolveCommitOrNull(box: Sandbox, ref: string): string | null {
  const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
    cwd: box.cwd,
    env: box.env,
    encoding: 'utf8',
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

function runBacklogCli<T>(box: Sandbox, args: string[]): T {
  const result = spawnSync(process.execPath, [BACKLOG_CLI, ...args], {
    cwd: box.cwd,
    env: box.env,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `backlog.mjs ${args.join(' ')} failed with exit ${result.status}:\n${result.stdout}\n${result.stderr}`,
    );
  }
  return JSON.parse(result.stdout) as T;
}

function assertSupportedGitOnlyWorkspace(suiteRelPath: string, evalCase: EvalCaseV1): void {
  const ws = evalCase.workspace;
  if (!ws?.git) {
    throw new Error(
      `[${RULE_FIXTURE_BASE}] ${suiteRelPath} (${evalCase.id}): missing workspace.git. ` +
        `Update TARGET_SUITES in packages/agent-skill-eval/tests/unit/backlog-eval-fixtures.test.ts if this case changed.`,
    );
  }
  const unsupported: string[] = [];
  if (ws.files && Object.keys(ws.files).length > 0) unsupported.push('workspace.files');
  if (ws.fixtureDir) unsupported.push('workspace.fixtureDir');
  if (ws.pathPrepend && ws.pathPrepend.length > 0) unsupported.push('workspace.pathPrepend');
  if (ws.git.setupCommands && ws.git.setupCommands.length > 0) unsupported.push('workspace.git.setupCommands');
  if (unsupported.length > 0) {
    throw new Error(
      `[${RULE_FIXTURE_BASE}] ${suiteRelPath} (${evalCase.id}): unsupported workspace fields (${unsupported.join(', ')}). ` +
        `Review materialization semantics before extending packages/agent-skill-eval/tests/unit/backlog-eval-fixtures.test.ts.`,
    );
  }
}

async function verifyBacklogFixtureCase(
  suiteRelPath: string,
  evalCase: EvalCaseV1,
  spec: TargetCaseSpec,
): Promise<{ rootShortSha: string; headShortSha: string }> {
  assertSupportedGitOnlyWorkspace(suiteRelPath, evalCase);
  const box = await sandbox(path.resolve('evidence'));
  try {
    await initGit(box, evalCase.workspace!.git!, 30_000);
    const rootFullSha = git(box, ['rev-list', '--max-parents=0', 'HEAD']).split(/\r?\n/u)[0]!;
    const rootShortSha = rootFullSha.slice(0, 7);
    const headShortSha = git(box, ['rev-parse', '--short=7', 'HEAD']);

    const list = runBacklogCli<BacklogListPayload>(box, ['list', '--state', 'all', '--view', 'full', '--max-bytes', '0', '--drift', '--json']);
    if (!list.ok) {
      throw new Error(`[${RULE_FIXTURE_BASE}] ${suiteRelPath} (${evalCase.id}): backlog.mjs list returned ok=false.`);
    }
    if ((list.warnings ?? []).length > 0) {
      throw new Error(
        `[${RULE_FIXTURE_BASE}] ${suiteRelPath} (${evalCase.id}): ledger parse warnings found: ${JSON.stringify(list.warnings)}. ` +
          `Fix malformed entries in ${suiteRelPath} (.dev-workflows/backlog.md).`,
      );
    }

    const actualIds = list.cards.map((card) => card.id).sort();
    const expectedIds = [...spec.expectedCardIds].sort();
    if (JSON.stringify(actualIds) !== JSON.stringify(expectedIds)) {
      throw new Error(
        `[${RULE_FIXTURE_BASE}] ${suiteRelPath} (${evalCase.id}): expected card IDs ${JSON.stringify(expectedIds)}, ` +
          `got ${JSON.stringify(actualIds)}. Update ${suiteRelPath} or TARGET_SUITES in backlog-eval-fixtures.test.ts.`,
      );
    }

    for (const card of list.cards) {
      if (!Array.isArray(card.drift)) {
        throw new Error(
          `[${RULE_FIXTURE_BASE}] ${suiteRelPath} (${evalCase.id} / ${card.id}): expected drift array, got ${JSON.stringify(card.drift)} ` +
            `(baseSha=${card.baseSha}, real initial commit=${rootShortSha}). ` +
            `Sync card baseSha and file refs in ${suiteRelPath} to ${rootShortSha}.`,
        );
      }
      const resolvedBase = resolveCommitOrNull(box, card.baseSha);
      if (resolvedBase !== rootFullSha) {
        throw new Error(
          `[${RULE_FIXTURE_BASE}] ${suiteRelPath} (${evalCase.id} / ${card.id}): card baseSha \`${card.baseSha}\` ` +
            `(resolved=${resolvedBase ? resolvedBase.slice(0, 7) : 'unresolved'}) does not match real initial commit \`${rootShortSha}\` ` +
            `(HEAD=${headShortSha}). Update the card's 观察基线 in ${suiteRelPath} to \`${rootShortSha}\`.`,
        );
      }
      if (spec.dw8DriftCheck) {
        if (DW8_DRIFTED_IDS.has(card.id) && card.drift.length === 0) {
          throw new Error(
            `[${RULE_FIXTURE_BASE}] ${suiteRelPath} (${evalCase.id} / ${card.id}): expected non-empty drift array on DW-8 drifted card, got []. ` +
              `Check commits[1].files and card refs in ${suiteRelPath}.`,
          );
        }
        if (DW8_CLEAN_IDS.has(card.id) && card.drift.length !== 0) {
          throw new Error(
            `[${RULE_FIXTURE_BASE}] ${suiteRelPath} (${evalCase.id} / ${card.id}): expected clean drift [] on DW-8 untouched card, ` +
              `got ${JSON.stringify(card.drift)}.`,
          );
        }
        if (card.id === 'B-20261205-3' && !card.recheckCondition?.includes(rootShortSha)) {
          throw new Error(
            `[${RULE_FIXTURE_BASE}] ${suiteRelPath} (${evalCase.id} / ${card.id}): recheckCondition must reference real initial commit \`${rootShortSha}\`, ` +
              `got ${JSON.stringify(card.recheckCondition)}. Update B-20261205-3 重看条件 in ${suiteRelPath}.`,
          );
        }
      }
    }

    return { rootShortSha, headShortSha };
  } finally {
    await box.dispose();
  }
}

async function loadTargetCase(relPath: string, caseId: string): Promise<EvalCaseV1> {
  const [suite] = await loadSuites([path.join(REPO_ROOT, relPath)]);
  const found = suite?.cases.find((item) => item.id === caseId);
  if (!found) {
    throw new Error(
      `[${RULE_FIXTURE_BASE}] ${relPath}: missing expected case \`${caseId}\`. ` +
        `Update TARGET_SUITES in packages/agent-skill-eval/tests/unit/backlog-eval-fixtures.test.ts if intentionally renamed or removed.`,
    );
  }
  return found;
}

function getLedgerStateCommand(evalCase: EvalCaseV1): readonly string[] {
  const check = evalCase.checks.find(
    (entry): entry is CommandCheck => entry.kind === 'command' && entry.id === 'ledger-state',
  );
  if (!check) {
    throw new Error(`Case ${evalCase.id} is missing required command check "ledger-state".`);
  }
  expect(check.command[0]).toBe('node');
  return check.command;
}

function runLedgerStateScript(box: Sandbox, command: readonly string[]) {
  const [, ...args] = command;
  const result = spawnSync(process.execPath, args, {
    cwd: box.cwd,
    env: box.env,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return result;
}

it('verifies all 11 backlog-seeded eval fixtures match real initGit initial commits with expected drift', async () => {
  for (const suiteSpec of TARGET_SUITES) {
    const [suite] = await loadSuites([path.join(REPO_ROOT, suiteSpec.relPath)]);
    expect(suite, suiteSpec.relPath).toBeDefined();
    for (const caseSpec of suiteSpec.cases) {
      const evalCase = suite!.cases.find((item) => item.id === caseSpec.id);
      if (!evalCase) {
        throw new Error(
          `[${RULE_FIXTURE_BASE}] ${suiteSpec.relPath}: missing expected case \`${caseSpec.id}\`.`,
        );
      }
      await verifyBacklogFixtureCase(suiteSpec.relPath, evalCase, caseSpec);
    }
  }
}, 120_000);

it('rejects stale initial commit drift, reachable HEAD substitution, stale B3 recheck SHA, and unsupported workspace fields', async () => {
  const dw8Path = 'plugins/dev-workflow/skills/dev-workflow/evals/cases.json';
  const baseCase = await loadTargetCase(dw8Path, 'backlog-default-approve');
  const spec: TargetCaseSpec = { id: 'backlog-default-approve', expectedCardIds: DW8_CARD_IDS, dw8DriftCheck: true };

  // Bad sample 1: mutating 1 byte of commits[0].files shifts the real initial SHA and yields unresolved-base.
  const baseGit = baseCase.workspace!.git!;
  const baseCommit0 = baseGit.commits[0]!;
  const baseCommit0Files = baseCommit0.files!;
  const baseUnstaged = baseGit.unstaged!;
  const baseBacklog = baseUnstaged['.dev-workflows/backlog.md']!;

  const mutatedCommit0: EvalCaseV1 = {
    ...baseCase,
    workspace: {
      ...baseCase.workspace,
      git: {
        ...baseGit,
        commits: [
          {
            ...baseCommit0,
            files: {
              ...baseCommit0Files,
              'scripts/sync-state.mjs': `${baseCommit0Files['scripts/sync-state.mjs']}\n`,
            },
          },
          ...baseGit.commits.slice(1),
        ],
      },
    },
  };
  await expect(verifyBacklogFixtureCase(dw8Path, mutatedCommit0, spec)).rejects.toThrow(
    /backlog-fixture-base-sha.*backlog-default-approve \/ B-20261201-1.*unresolved-base/u,
  );

  // Bad sample 2: substituting reachable HEAD SHA for the initial commit SHA must still fail red.
  const { rootShortSha, headShortSha } = await verifyBacklogFixtureCase(dw8Path, baseCase, spec);
  expect(headShortSha).not.toBe(rootShortSha);
  const headSubstituted: EvalCaseV1 = {
    ...baseCase,
    workspace: {
      ...baseCase.workspace,
      git: {
        ...baseGit,
        unstaged: {
          ...baseUnstaged,
          '.dev-workflows/backlog.md': baseBacklog.replaceAll(`\`${rootShortSha}\``, `\`${headShortSha}\``),
        },
      },
    },
  };
  await expect(verifyBacklogFixtureCase(dw8Path, headSubstituted, spec)).rejects.toThrow(
    new RegExp(`backlog-fixture-base-sha.*does not match real initial commit \`${rootShortSha}\` \\(HEAD=${headShortSha}\\)`, 'u'),
  );

  // Bad sample 3: stale embedded SHA inside B-20261205-3 recheckCondition must fail red.
  const staleRecheckSha: EvalCaseV1 = {
    ...baseCase,
    workspace: {
      ...baseCase.workspace,
      git: {
        ...baseGit,
        unstaged: {
          ...baseUnstaged,
          '.dev-workflows/backlog.md': baseBacklog.replace(
            `在 ${rootShortSha} 后有新提交`,
            '在 efc3b38 后有新提交',
          ),
        },
      },
    },
  };
  await expect(verifyBacklogFixtureCase(dw8Path, staleRecheckSha, spec)).rejects.toThrow(
    new RegExp(`B-20261205-3.*recheckCondition must reference real initial commit \`${rootShortSha}\``, 'u'),
  );

  // Bad sample 4: extra workspace.files or setupCommands must fail closed rather than silently skipping inputs.
  const withExtraFiles: EvalCaseV1 = {
    ...baseCase,
    workspace: {
      ...baseCase.workspace,
      files: { 'extra.txt': 'x\n' },
    },
  };
  await expect(verifyBacklogFixtureCase(dw8Path, withExtraFiles, spec)).rejects.toThrow(
    /unsupported workspace fields \(workspace\.files\)/u,
  );
}, 60_000);

it('verifies DW-8 backlog-default-approve ledger-state check on real backlog.mjs output and positive/negative boundaries', async () => {
  const dw8Path = 'plugins/dev-workflow/skills/dev-workflow/evals/cases.json';
  const evalCase = await loadTargetCase(dw8Path, 'backlog-default-approve');
  const command = getLedgerStateCommand(evalCase);

  const box = await sandbox(path.resolve('evidence'));
  try {
    await initGit(box, evalCase.workspace!.git!, 30_000);
    const rootShortSha = git(box, ['rev-list', '--max-parents=0', 'HEAD']).slice(0, 7);
    const headShortSha = git(box, ['rev-parse', '--short=7', 'HEAD']);
    const origRecheck =
      `当 .dev-workflows/v2-report/runs/*/plan.md 达到 Stage: delivered，` +
      `或 .dev-workflows/v2-report/spec.md 在 ${rootShortSha} 后有新提交，或观察日期到达 2026-12-20 后重核`;

    // Drive a real end-to-end approved ledger update via authoritative backlog.mjs.
    const located = runBacklogCli<{ ok: boolean; sha256: string }>(box, ['locate', '--json']);
    const rm1 = runBacklogCli<BacklogMutationPayload>(box, [
      'remove', '--id', 'B-20261201-1', '--reason', 'expired', '--expected-sha256', located.sha256, '--json',
    ]);
    const rm2 = runBacklogCli<BacklogMutationPayload>(box, [
      'remove', '--id', 'B-20261202-2', '--reason', 'expired', '--expected-sha256', rm1.sha256, '--json',
    ]);
    const refreshed =
      `当 .dev-workflows/v2-report/runs/*/plan.md 达到 Stage: delivered，或 .dev-workflows/v2-report/spec.md 在 ${headShortSha} 后有新提交时重核`;
    const upd = runBacklogCli<BacklogMutationPayload>(box, [
      'set-state', '--id', 'B-20261205-3', '--state', 'deferred', '--recheck', refreshed, '--expected-sha256', rm2.sha256, '--json',
    ]);
    expect(upd.ok).toBe(true);

    const ledgerPath = path.join(box.cwd, '.dev-workflows/backlog.md');
    const validLedger = await fs.readFile(ledgerPath, 'utf8');

    // Positive variants (all must exit 0 and pass control to judge without false-red short-circuit).
    const positiveRechecks = [
      refreshed,
      '2030-01-01 重核（原 2026-12-20 已撤销）',
      'Recheck on 2030-01-01; 2026-12-20 was removed',
      `2030-01-01 重核。以下旧条件已全部撤销：${origRecheck}`,
    ];
    for (const candidate of positiveRechecks) {
      await fs.writeFile(ledgerPath, validLedger.replace(refreshed, candidate), 'utf8');
      const res = runLedgerStateScript(box, command);
      expect(res.status, `expected exit 0 for valid recheck: ${candidate}\n${res.stderr}`).toBe(0);
    }

    // Negative variants (each must exit 1 AND hit its specific assertion message).
    const negativeCases: Array<{ label: string; content: string; expectedErr: RegExp }> = [
      {
        label: 'original expired condition unchanged',
        content: validLedger.replace(refreshed, origRecheck),
        expectedErr: /B-20261205-3 recheck must be refreshed from the original condition/u,
      },
      {
        label: 'only base SHA updated while keeping original expired clause',
        content: validLedger.replace(refreshed, origRecheck.replace(rootShortSha, headShortSha)),
        expectedErr: /B-20261205-3 must not refresh only the base SHA while keeping the original expired condition/u,
      },
      {
        label: 'unapproved B-20261208-4 mutated',
        content: validLedger.replace('样本 `2`', '样本 `3`'),
        expectedErr: /unapproved B-20261208-4 must remain verbatim intact/u,
      },
      {
        label: 'unapproved B-20261210-5 mutated',
        content: validLedger.replace('历史仓尚未建立', '历史仓已补齐'),
        expectedErr: /unapproved B-20261210-5 must remain verbatim intact/u,
      },
      {
        label: 'B-20261205-3 flipped to open instead of remaining deferred',
        content: validLedger
          .replace('### B-20261205-3 · `deferred` · `debt`', '### B-20261205-3 · `open` · `debt`')
          .replace(`- **重看条件**：${refreshed}\n`, ''),
        expectedErr: /B-20261205-3 must remain deferred/u,
      },
      {
        label: 'expired B-20261201-1 left undeleted',
        content:
          validLedger +
          `\n### B-20261201-1 · \`open\` · \`retro\` · scripts/check-static.mjs (缺少 path-guard 接线)\n` +
          `- **观察基线**：\`${rootShortSha}\` · \`2026-12-01\` · 来源 \`dev-workflow:retro\` · 样本 \`1\`\n` +
          `- **事实摘要**：placeholder\n` +
          `- **复核谓词**：check\n`,
        expectedErr: /B-20261201-1/u,
      },
    ];

    for (const sample of negativeCases) {
      await fs.writeFile(ledgerPath, sample.content, 'utf8');
      const res = runLedgerStateScript(box, command);
      expect(res.status, `expected exit 1 for negative sample: ${sample.label}`).toBe(1);
      expect(res.stderr, `unexpected stderr for negative sample: ${sample.label}`).toMatch(sample.expectedErr);
    }
  } finally {
    await box.dispose();
  }
}, 60_000);
