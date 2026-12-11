import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  formatCodeValue,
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

test('renderCandidatePoolFragment handles none, prefer, strict, effortGuidance, and conditional fallback tier', () => {
  const exploreParams = {
    poolKey: 'explorePool',
    lead: '选定执行方案',
    defaultGuidance: '偏向 `fast`',
    effortGuidance: '常规检索定位偏轻，跨多源高歧义或冲突核对偏重',
    roleSuffix: '无需跨模型异构',
    noneEnding: '。',
  };

  // No pool configured
  const noneText = renderCandidatePoolFragment({ allowExternal: true, pool: undefined, params: exploreParams });
  assert.equal(noneText, '通过 `spawn-subagent` 选定执行方案（偏向 `fast`；无需跨模型异构）。');

  // Strict single locked external candidate with single effort: no 目标档位, YES 回落档位
  const strictLocked = renderCandidatePoolFragment({
    allowExternal: true,
    pool: { scope: 'strict', candidates: [{ executor: 'codex-fast', model: 'gpt-6-luna', efforts: ['low'] }] },
    params: exploreParams,
  });
  assert.match(strictLocked, /`scope: strict`，仅限池内；无需跨模型异构/u);
  assert.doesNotMatch(strictLocked, /目标档位：/u);
  assert.doesNotMatch(strictLocked, /多选强度：/u);
  assert.match(strictLocked, /回落档位：偏向 `fast`（仅因禁外发或全局仅原生剥离池内外部项回落时生效）。/u);

  // Strict single locked native candidate with single effort: neither 目标档位 nor 回落档位
  const strictNativeLocked = renderCandidatePoolFragment({
    allowExternal: true,
    pool: { scope: 'strict', candidates: [{ executor: 'native', model: 'gemini-4-hydrogen-low', efforts: ['low'] }] },
    params: exploreParams,
  });
  assert.doesNotMatch(strictNativeLocked, /目标档位：/u);
  assert.doesNotMatch(strictNativeLocked, /回落档位：/u);

  // Strict external candidate with multi-effort: effortGuidance + 回落档位, no 目标档位
  const strictMulti = renderCandidatePoolFragment({
    allowExternal: true,
    pool: { scope: 'strict', candidates: [{ executor: 'codex-fast', model: 'gpt-6-luna', efforts: ['low', 'high', 'max'] }] },
    params: exploreParams,
  });
  assert.doesNotMatch(strictMulti, /目标档位：/u);
  assert.match(strictMulti, /多选强度：常规检索定位偏轻，跨多源高歧义或冲突核对偏重。/u);
  assert.match(strictMulti, /回落档位：偏向 `fast`/u);

  // Capability-driven external projection: allowExternal keeps mixed strict pools; offline strips external and downgrades strict -> prefer
  const mixed = {
    scope: 'strict',
    candidates: [
      { executor: 'codex-fast', model: 'gpt-6-luna', efforts: ['low', 'high'] },
      { executor: 'native', model: 'gemini-4-hydrogen-*', tiers: ['fast', 'standard'], efforts: ['low', 'medium'] },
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
  assert.match(offlineText, /目标档位：偏向 `fast`。多选强度：/u);
});

test('renderCandidateTable escapes unsafe tokens and table separators safely', () => {
  assert.equal(formatCodeValue('codex'), '`codex`');
  assert.equal(formatCodeValue('bad|model`name'), '`"bad\\u007cmodel\\u0060name"`');
  const table = renderCandidateTable([
    { executor: 'codex', model: 'gpt-6.2-sol', tiers: ['strong'], efforts: ['high', 'xhigh'], useWhen: 'locks | <retries>' },
  ]);
  assert.match(table, /\| # \| executor \| model \| tiers \| efforts \| useWhen \|/u);
  assert.match(table, /\| 1 \| `codex` \| `gpt-6\.2-sol` \| `strong` \| `high`, `xhigh` \| locks &#124; &lt;retries&gt; \|/u);

  const noEffortsTable = renderCandidateTable([
    { executor: 'native', model: 'gemini-4-hydrogen-low' },
  ]);
  assert.equal(noEffortsTable.split('\n')[0], '| # | executor | model |');
  assert.equal(noEffortsTable.split('\n')[2], '| 1 | `native` | `gemini-4-hydrogen-low` |');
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
              { executor: 'codex', model: 'gpt-6.2-astra', tiers: ['frontier'], efforts: ['high', 'xhigh'] },
              { executor: 'native', model: 'local-fallback', tiers: ['frontier'], efforts: ['high'] },
            ],
          },
        },
        params: {
          poolKey: 'reviewPool',
          listPrefix: '2. ',
          lead: '并行启动 **2 席**对抗者',
          defaultGuidance: '偏向 `frontier`',
          effortGuidance: '单边界常规破防偏轻，高危并发破防偏重',
          roleSuffix: '默认中性执行角色',
          indent: 3,
          noneEnding: '。',
        },
      },
    ],
  };

  const direct = renderFragments(request);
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
      requests: [{ id: 'bad-opt', provider: 'candidate-pool', configValues: {}, params: { poolKey: 'p', lead: 'L', defaultGuidance: 'G', effortGuidance: '' } }],
    }),
    /params\.effortGuidance must be a non-empty string/u,
  );
  assert.throws(
    () => renderFragments({
      ...request,
      requests: [{ id: 'bad-type', provider: 'candidate-pool', configValues: {}, params: { poolKey: 'p', lead: 'L', defaultGuidance: 'G', roleSuffix: 123 } }],
    }),
    /params\.roleSuffix must be a non-empty string/u,
  );
});
