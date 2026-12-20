import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  escapeTableText,
  formatCodeValue,
  formatEffortBoundsCell,
  projectPoolForPlatform,
  renderCandidatePoolFragment,
  renderCandidateTable,
} from './lib/candidate-pool-render.mjs';
import { renderFragments } from './render-fragments.mjs';

const execFileAsync = promisify(execFile);

const managedCapabilities = (platform, scope = 'project', managedCommands = true) => ({
  schemaVersion: 3,
  platform,
  scope,
  features: {
    'skill.managed-commands': managedCommands
      ? { status: 'supported', reasonCodes: [], values: ['aw.managed-commands.v3'] }
      : { status: 'unsupported', reasonCodes: ['interface-unsupported'], values: [] },
  },
});

test('renderCandidatePoolFragment always names the target tier and guides only unlocked efforts', () => {
  const exploreParams = {
    poolKey: 'explorePool',
    lead: '选定执行方案',
    targetTier: 'fast',
    effortGuidance: '常规检索定位偏轻，跨多源高歧义或冲突核对偏重',
    roleSuffix: '无需跨模型异构',
    noneEnding: '。',
  };
  const render = (pool) => renderCandidatePoolFragment({ allowExternal: true, pool, params: exploreParams });
  const noneText = render();
  assert.match(noneText, /目标档位：`fast`/u);
  assert.match(noneText, /轻重微调：常规检索定位偏轻/u);
  assert.ok(noneText.endsWith('无需跨模型异构）。'));

  for (const executor of ['native', 'codex-fast']) {
    const locked = render({ scope: 'strict', candidates: [{ executor, model: 'fixed', minEffort: 'low', maxEffort: 'low' }] });
    assert.match(locked, /`scope: strict`，仅限池内；无需跨模型异构/u);
    assert.match(locked, /目标档位：`fast`/u);
    assert.doesNotMatch(locked, /偏向|轻重微调|回落档位/u);
  }

  // Capability-driven external projection: allowExternal keeps mixed strict pools; offline strips external and downgrades strict -> prefer
  const mixed = {
    scope: 'strict',
    candidates: [
      { executor: 'codex-fast', model: 'gpt-6-luna', minEffort: 'low', maxEffort: 'high' },
      { executor: 'native', model: 'gemini-4-hydrogen-*', maxEffort: 'medium' },
    ],
  };
  const localProjected = projectPoolForPlatform(mixed, { allowExternal: true });
  assert.deepEqual(localProjected, mixed);

  const offlineProjected = projectPoolForPlatform(mixed, { allowExternal: false });
  assert.equal(offlineProjected.scope, 'prefer');
  assert.equal(offlineProjected.candidates.length, 1);
  assert.equal(offlineProjected.candidates[0].executor, 'native');

  const offlinePureNative = projectPoolForPlatform(
    { scope: 'strict', candidates: [{ executor: 'native', model: 'local-model' }] },
    { allowExternal: false },
  );
  assert.equal(offlinePureNative.scope, 'strict');

  const offlineBareOnly = projectPoolForPlatform(
    { scope: 'strict', candidates: [{ executor: 'codex-fast', model: 'gpt-6-luna' }, { executor: 'native' }] },
    { allowExternal: false },
  );
  assert.equal(offlineBareOnly, undefined);

  const offlineText = renderCandidatePoolFragment({ allowExternal: false, pool: mixed, params: exploreParams });
  assert.match(offlineText, /`scope: prefer`/u);
  assert.doesNotMatch(offlineText, /codex-fast/u);
  assert.match(offlineText, /目标档位：`fast`。轻重微调：常规检索定位偏轻/u);
});

test('renderFragments rejects inverted standard bounds, preserves custom levels and projects native bounds offline', () => {
  const render = (candidates, managed = true) => renderFragments({
    schemaVersion: 1,
    platform: 'generic',
    platformCapabilities: managedCapabilities('generic', 'project', managed),
    requests: [{
      id: 'swarm', provider: 'candidate-pool',
      params: { poolKey: 'swarmPool', lead: '派发', targetTier: 'standard' },
      configValues: { swarmPool: { scope: 'strict', candidates } },
    }],
  }).fragments.swarm.text;
  assert.throws(() => render([{ minEffort: 'xhigh', maxEffort: 'low' }]), /minEffort.*maxEffort/u);
  assert.throws(() => render([
    { executor: 'external', minEffort: 'high', maxEffort: 'low' },
  ], false), /minEffort.*maxEffort/u);
  assert.throws(() => render([
    { executor: 'external' }, { minEffort: 'max', maxEffort: 'minimal' },
  ], false), /candidates\[1\].*minEffort.*maxEffort/u);
  const text = render([
    { minEffort: 'high' }, { maxEffort: 'xhigh' }, { minEffort: 'persistent', maxEffort: 'low' },
    { minEffort: 'high', maxEffort: 'high' }, {},
  ], false);
  assert.match(text, /`>=high`/u);
  assert.match(text, /`<=xhigh`/u);
  assert.match(text, /`persistent\.\.low`/u);
  assert.match(text, /\| 4 \| `native` \| — \| `high` \|/u);
  assert.match(text, /\| 5 \| `native` \| — \| — \|/u);
  assert.match(text, /轻重微调/u);
});

test('renderCandidateTable escapes unsafe tokens and table separators safely', () => {
  assert.equal(formatCodeValue('codex'), '`codex`');
  assert.equal(formatCodeValue('bad|model`name'), '`"bad\\u007cmodel\\u0060name"`');
  const table = renderCandidateTable([
    { executor: 'codex', model: 'gpt-6.2-sol', minEffort: 'high', maxEffort: 'xhigh', useWhen: 'locks | <retries>' },
  ]);
  assert.match(table, /\| # \| executor \| model \| effort \| useWhen \|/u);
  assert.match(table, /\| 1 \| `codex` \| `gpt-6\.2-sol` \| `high\.\.xhigh` \| locks &#124; &lt;retries&gt; \|/u);

  const noEffortsTable = renderCandidateTable([
    { executor: 'native', model: 'gemini-4-hydrogen-low' },
  ]);
  assert.equal(noEffortsTable.split('\n')[0], '| # | executor | model |');
  assert.equal(noEffortsTable.split('\n')[2], '| 1 | `native` | `gemini-4-hydrogen-low` |');
});

test('escapeTableText strips ANSI/OSC/control characters while preserving newline-to-space and table escapes', () => {
  assert.equal(escapeTableText('\x1b[31mRED\x1b[0m'), 'RED');
  assert.equal(escapeTableText('\x1b]8;;https://evil.example\x07CLICK\x1b]8;;\x07'), 'CLICK');
  assert.equal(
    escapeTableText('A\u202EB\u0000C\u2028D\u2029E\nF|G`<H>&\\I'),
    'ABCDE F&#124;G&#96;&lt;H&gt;&amp;&#92;I',
  );
  assert.equal(escapeTableText('\x1b[31m\n\x1b[0m'), '');

  const controlOnlyTable = renderCandidateTable([
    { executor: 'native', model: 'm1', useWhen: '\x1b[31m\n\x1b[0m' },
  ]);
  assert.equal(controlOnlyTable.split('\n')[0], '| # | executor | model |');
  assert.equal(
    projectPoolForPlatform({ scope: 'prefer', candidates: [{ executor: 'native', useWhen: '\x1b[31m\x1b[0m' }] }, { allowExternal: false }),
    undefined,
  );
});

test('normalizes whitespace/case effort bounds and omits effort guidance only for strict single-locked pools', () => {
  const params = {
    poolKey: 'explorePool',
    lead: '选定探索方案',
    targetTier: 'fast',
    effortGuidance: '常规检索定位偏轻，跨多源高歧义或冲突核对偏重',
  };

  // Whitespace-only bounds count as unbounded: omit effort column, fold bare native, keep effort guidance.
  const blankStrict = renderCandidatePoolFragment({
    allowExternal: true,
    pool: { scope: 'strict', candidates: [{ executor: 'codex', model: 'gpt-6-luna', minEffort: '   ', maxEffort: '   ' }] },
    params,
  });
  assert.doesNotMatch(blankStrict, /\| effort \|/u);
  assert.match(blankStrict, /轻重微调：常规检索定位偏轻/u);
  assert.equal(
    projectPoolForPlatform({ scope: 'prefer', candidates: [{ executor: 'native', minEffort: '   ', maxEffort: '   ' }] }, { allowExternal: false }),
    undefined,
  );

  // Padded or mixed-case standard tokens collapse to canonical lowercase lock and omit guidance in strict pools.
  for (const [minEffort, maxEffort, expectedCell] of [
    [' medium ', 'medium', '`medium`'],
    ['HIGH', 'high', '`high`'],
    ['RAPID', 'RAPID', '`RAPID`'],
  ]) {
    assert.equal(formatEffortBoundsCell({ minEffort, maxEffort }), expectedCell);
    const strictLocked = renderCandidatePoolFragment({
      allowExternal: true,
      pool: { scope: 'strict', candidates: [{ executor: 'codex', model: 'gpt-6-luna', minEffort, maxEffort }] },
      params,
    });
    assert.ok(strictLocked.includes(`| 1 | \`codex\` | \`gpt-6-luna\` | ${expectedCell} |`), expectedCell);
    assert.doesNotMatch(strictLocked, /轻重微调/u, expectedCell);
  }

  // Custom non-standard tokens remain case-sensitive: rapid != RAPID is not locked.
  assert.equal(formatEffortBoundsCell({ minEffort: 'rapid', maxEffort: 'RAPID' }), '`rapid..RAPID`');
  const customCaseStrict = renderCandidatePoolFragment({
    allowExternal: true,
    pool: { scope: 'strict', candidates: [{ executor: 'codex', model: 'gpt-6-luna', minEffort: 'rapid', maxEffort: 'RAPID' }] },
    params,
  });
  assert.ok(customCaseStrict.includes('| `rapid..RAPID` |'));
  assert.match(customCaseStrict, /轻重微调：常规检索定位偏轻/u);

  // scope: prefer pools (including strict pools downgraded offline) must always keep effort guidance for fallback seats.
  const preferLocked = renderCandidatePoolFragment({
    allowExternal: true,
    pool: {
      scope: 'prefer',
      candidates: [{ executor: 'codex', model: 'gpt-6-luna', minEffort: 'medium', maxEffort: 'medium', useWhen: '仅限 SQL 查询' }],
    },
    params,
  });
  assert.match(preferLocked, /`scope: prefer`/u);
  assert.match(preferLocked, /轻重微调：常规检索定位偏轻/u);

  const downgradedLocked = renderCandidatePoolFragment({
    allowExternal: false,
    pool: {
      scope: 'strict',
      candidates: [
        { executor: 'codex', model: 'gpt-6-luna', minEffort: 'medium', maxEffort: 'medium' },
        { executor: 'native', model: 'local-m', minEffort: 'high', maxEffort: 'high' },
      ],
    },
    params,
  });
  assert.match(downgradedLocked, /`scope: prefer`/u);
  assert.match(downgradedLocked, /轻重微调：常规检索定位偏轻/u);
});

test('render-fragments CLI contract processes batch requests, gates external pools by skill.managed-commands, and rejects invalid requests', async () => {
  const scriptPath = fileURLToPath(new URL('./render-fragments.mjs', import.meta.url));
  const request = {
    schemaVersion: 1,
    platform: 'codex',
    scope: 'project',
    platformCapabilities: managedCapabilities('codex', 'project', true),
    consumer: { pluginId: 'official/dev-workflow', name: 'dev-workflow', version: '0.3.0' },
    providerPlugin: { pluginId: 'official/agent-subagent', name: 'agent-subagent', version: '0.4.0' },
    providerConfig: { values: {} },
    requests: [
      {
        id: 'review-adversarial',
        provider: 'candidate-pool',
        configValues: {
          reviewPool: {
            scope: 'strict',
            candidates: [
              { executor: 'codex', model: 'gpt-6.2-astra', minEffort: 'high', maxEffort: 'xhigh' },
              { executor: 'native', model: 'local-fallback', minEffort: 'high', maxEffort: 'high' },
            ],
          },
        },
        params: {
          poolKey: 'reviewPool',
          listPrefix: '2. ',
          lead: '并行启动 **2 席**对抗者',
          targetTier: 'frontier',
          effortGuidance: '单边界常规破防偏轻，高危并发破防偏重',
          roleSuffix: '默认中性执行角色',
          indent: 3,
          noneEnding: '。',
        },
      },
    ],
  };

  const [slot] = request.requests;
  for (const targetTier of [undefined, 'unknown', ['fast']]) {
    assert.throws(() => renderFragments({
      ...request, requests: [{ ...slot, params: { ...slot.params, targetTier } }],
    }), /params\.targetTier/u);
  }
  const direct = renderFragments(request);
  assert.match(direct.fragments[slot.id].text, /目标档位：`frontier`。轻重微调：单边界常规破防偏轻/u);
  assert.equal(direct.schemaVersion, 1);
  assert.deepEqual(Object.keys(direct.fragments), ['review-adversarial']);
  assert.match(direct.fragments['review-adversarial'].text, /^2\. 通过 `spawn-subagent`/u);
  assert.match(direct.fragments['review-adversarial'].text, /\n   \| # \| executor \|/u);
  assert.match(direct.fragments['review-adversarial'].text, /`scope: strict`/u);
  assert.match(direct.fragments['review-adversarial'].text, /\| 1 \| `codex` \| `gpt-6\.2-astra`/u);

  // Local generic with skill.managed-commands supported preserves external candidates symmetrically with Native platforms
  const localGeneric = renderFragments({
    ...request,
    platform: 'generic',
    platformCapabilities: managedCapabilities('generic', 'project', true),
  });
  assert.equal(localGeneric.fragments['review-adversarial'].text, direct.fragments['review-adversarial'].text);

  // Offline export (skill.managed-commands unsupported) strips external candidates and downgrades strict -> prefer on BOTH generic and Native platforms
  for (const platform of ['generic', 'codex']) {
    const offline = renderFragments({
      ...request,
      platform,
      platformCapabilities: managedCapabilities(platform, 'project', false),
    });
    const text = offline.fragments['review-adversarial'].text;
    assert.match(text, /`scope: prefer`/u, platform);
    assert.doesNotMatch(text, /`codex` \| `gpt-6\.2-astra`/u, platform);
    assert.match(text, /\| 1 \| `native` \| `local-fallback`/u, platform);
  }

  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [scriptPath], { timeout: 5000 }, (error, out) => {
      if (error) reject(error);
      else resolve(out);
    });
    child.stdin.end(JSON.stringify(request));
  });
  assert.deepEqual(JSON.parse(stdout), direct);

  for (const badCaps of [
    undefined,
    { schemaVersion: 2, platform: 'codex', scope: 'project', features: {} },
    { schemaVersion: 3, platform: 'generic', scope: 'project', features: {} },
    { schemaVersion: 3, platform: 'codex', scope: 'user', features: {} },
    { schemaVersion: 3, platform: 'codex', scope: 'project' },
  ]) {
    assert.throws(
      () => renderFragments({ ...request, platformCapabilities: badCaps }),
      /platformCapabilities v3/u,
    );
  }

  assert.throws(
    () => renderFragments({ ...request, requests: [{ id: 'bad', provider: 'unknown', configValues: {}, params: {} }] }),
    /Unsupported fragment provider/u,
  );
  assert.throws(
    () => renderFragments({
      ...request,
      requests: [{ id: 'bad-opt', provider: 'candidate-pool', configValues: {}, params: { poolKey: 'p', lead: 'L', targetTier: 'standard', effortGuidance: '' } }],
    }),
    /params\.effortGuidance must be a non-empty string/u,
  );
  assert.throws(
    () => renderFragments({
      ...request,
      requests: [{ id: 'bad-type', provider: 'candidate-pool', configValues: {}, params: { poolKey: 'p', lead: 'L', targetTier: 'standard', roleSuffix: 123 } }],
    }),
    /params\.roleSuffix must be a non-empty string/u,
  );
});

test('preserves backend standard effort casing from suggestion through pool rendering to run precheck', async () => {
  assert.equal(formatEffortBoundsCell({ minEffort: 'HIGH', maxEffort: 'HIGH' }), '`HIGH`');
  assert.equal(formatEffortBoundsCell({ minEffort: 'HIGH' }), '`>=HIGH`');
  assert.equal(formatEffortBoundsCell({ maxEffort: 'HIGH' }), '`<=HIGH`');
  assert.equal(formatEffortBoundsCell({ minEffort: 'LOW', maxEffort: 'HIGH' }), '`LOW..HIGH`');

  const { suggest } = await import('./config-suggestions.mjs');
  const { selectExecution } = await import('../commands/scripts/runtime/plan.mjs');
  const executor = {
    key: 'upper-static',
    adapter: 'codex',
    modelsPolicy: 'override',
    models: [{ id: 'm-upper', efforts: ['HIGH'] }],
  };
  const suggestion = await suggest({
    schemaVersion: 2,
    kind: 'object',
    provider: 'executor-model-profile',
    targets: ['model', 'minEffort', 'maxEffort'],
    profile: 'codex',
    platform: 'codex',
    cwd: process.cwd(),
    providerConfigValues: { subagentCommands: [executor] },
    dependencyValues: { executor: 'upper-static' },
  }, { env: {}, probe: assert.fail });
  const modelItem = suggestion.items.find((item) => item.set?.model === 'm-upper');
  const lockItem = modelItem?.children?.items?.find((item) => item.set?.minEffort === 'HIGH');
  assert.deepEqual(lockItem?.set, { minEffort: 'HIGH', maxEffort: 'HIGH' });

  const fragment = renderCandidatePoolFragment({
    allowExternal: true,
    pool: {
      scope: 'strict',
      candidates: [{ executor: 'upper-static', model: 'm-upper', ...lockItem.set }],
    },
    params: { poolKey: 'explorePool', lead: '探索池：', targetTier: 'fast', effortGuidance: '常规基线' },
  });
  const renderedEffort = fragment.match(/\| 1 \| `upper-static` \| `m-upper` \| `([^`]+)` \|/u)?.[1];
  assert.equal(renderedEffort, 'HIGH');
  assert.doesNotMatch(fragment, /轻重微调/u);

  const selected = selectExecution({
    installedIdentity: { platform: 'codex', pluginName: 'agent-subagent' },
    resourceRoot: '/tmp/aw-resource-root',
    values: { subagentCommands: [executor] },
  }, { executor: 'upper-static', model: 'm-upper', reasoningEffort: renderedEffort });
  assert.equal(selected.execution.reasoningEffort, 'HIGH');
});

test('renderFragments supports params.fallbackPoolKey with strict isolation on offline projection and effective key error paths', () => {
  const makeRequest = (configValues, { managed = true, params = {} } = {}) => ({
    schemaVersion: 1,
    platform: 'codex',
    scope: 'project',
    platformCapabilities: managedCapabilities('codex', 'project', managed),
    requests: [{
      id: 'review-adversarial',
      provider: 'candidate-pool',
      configValues,
      params: {
        poolKey: 'adversarialReviewPool',
        fallbackPoolKey: 'reviewPool',
        lead: '启动独立边界验证者',
        targetTier: 'frontier',
        ...params,
      },
    }],
  });

  const reviewPool = {
    scope: 'prefer',
    candidates: [{ executor: 'native', model: 'slow-deep-review-model' }],
  };
  const externalOnlyBoundaryPool = {
    scope: 'strict',
    candidates: [{ executor: 'codex', model: 'gpt-6.3-astra', minEffort: 'high', maxEffort: 'xhigh' }],
  };

  // Unset primary falls back to fallbackPoolKey (both online and offline).
  const fallbackOnline = renderFragments(makeRequest({ reviewPool })).fragments['review-adversarial'].text;
  assert.match(fallbackOnline, /`native` \| `slow-deep-review-model`/u);
  const fallbackOffline = renderFragments(makeRequest({ reviewPool }, { managed: false })).fragments['review-adversarial'].text;
  assert.match(fallbackOffline, /`native` \| `slow-deep-review-model`/u);

  // Explicit primary overrides fallbackPoolKey online.
  const explicitOnline = renderFragments(makeRequest({
    adversarialReviewPool: externalOnlyBoundaryPool,
    reviewPool,
  })).fragments['review-adversarial'].text;
  assert.match(explicitOnline, /`codex` \| `gpt-6\.3-astra`/u);
  assert.doesNotMatch(explicitOnline, /slow-deep-review-model/u);

  // Critical anti-leak guard: explicit external-only primary projected offline to empty must fall back to base policy, NEVER leak fallbackPoolKey native models.
  const explicitOffline = renderFragments(makeRequest({
    adversarialReviewPool: externalOnlyBoundaryPool,
    reviewPool,
  }, { managed: false })).fragments['review-adversarial'].text;
  assert.doesNotMatch(explicitOffline, /slow-deep-review-model|gpt-6\.3-astra/u);
  assert.match(explicitOffline, /目标档位：`frontier`/u);

  // Inverted effort bounds point to the actual effective pool key (primary vs fallback).
  assert.throws(
    () => renderFragments(makeRequest({
      adversarialReviewPool: { scope: 'prefer', candidates: [{ executor: 'codex', minEffort: 'xhigh', maxEffort: 'low' }] },
      reviewPool,
    })),
    /adversarialReviewPool\.candidates\[0\]: minEffort must not exceed maxEffort/u,
  );
  assert.throws(
    () => renderFragments(makeRequest({
      reviewPool: { scope: 'prefer', candidates: [{ executor: 'native' }, { executor: 'native', minEffort: 'xhigh', maxEffort: 'low' }] },
    })),
    /reviewPool\.candidates\[1\]: minEffort must not exceed maxEffort/u,
  );
  assert.throws(
    () => renderFragments(makeRequest({
      adversarialReviewPool: { scope: 'strict', candidates: [{ executor: 'codex', minEffort: 'high', maxEffort: 'low' }] },
    }, { managed: false })),
    /adversarialReviewPool\.candidates\[0\]: minEffort must not exceed maxEffort/u,
  );

  // Leading/trailing whitespace in poolKey / fallbackPoolKey is normalized consistently across lookup and error paths.
  const paddedFallback = renderFragments(makeRequest(
    { reviewPool },
    { params: { poolKey: ' adversarialReviewPool ', fallbackPoolKey: ' reviewPool ' } },
  )).fragments['review-adversarial'].text;
  assert.match(paddedFallback, /`native` \| `slow-deep-review-model`/u);
  assert.throws(
    () => renderFragments(makeRequest(
      { adversarialReviewPool: { scope: 'prefer', candidates: [{ executor: 'codex', minEffort: 'xhigh', maxEffort: 'low' }] } },
      { params: { poolKey: ' adversarialReviewPool ', fallbackPoolKey: ' reviewPool ' } },
    )),
    /adversarialReviewPool\.candidates\[0\]: minEffort must not exceed maxEffort/u,
  );

  // Invalid fallbackPoolKey params are rejected.
  for (const badFallback of ['', '   ', 123, 'adversarialReviewPool']) {
    assert.throws(
      () => renderFragments(makeRequest({}, { params: { fallbackPoolKey: badFallback } })),
      /params\.fallbackPoolKey/u,
    );
  }
});
