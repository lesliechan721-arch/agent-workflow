import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { setupTriggerWorkspace as setupDecisionTriggerWorkspace } from '../skills/decision-grill/evals/trigger-fixture.mjs';
import {
  gradeBuilderWorkflow,
  prepareBuilderWorkflow,
} from '../skills/decision-prototype/evals/prototype-builder-workflow.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const localPluginRoot = path.resolve(scriptDir, '..');
const requiredSkills = ['decision-grill', 'decision-prototype'];
const availableSkills = [...requiredSkills, 'explain-clearly', 'spawn-subagent'];
const participantPluginMap = {
  'decision-grill': 'decision-kit',
  'decision-prototype': 'decision-kit',
  'explain-clearly': 'human-content',
  'spawn-subagent': 'agent-subagent',
};

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

async function resolveContext() {
  if (!process.env.AW_PLUGIN_CONTEXT) {
    return {
      sourceRoot: localPluginRoot,
      bundleRoot: localPluginRoot,
      platform: null,
    };
  }

  const context = await readJson(process.env.AW_PLUGIN_CONTEXT);
  assert.equal(context.event, 'test');
  assert.equal(context.plugin.name, 'decision-kit');
  assert.ok(['codex', 'claude'].includes(context.platform));
  return {
    sourceRoot: context.sourceRoot,
    bundleRoot: context.plugin.rootDir,
    platform: context.platform,
  };
}

function assertStrictStableSemver(value) {
  assert.match(value, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
}

function assertOpenAiMetadata(openaiYaml, skillName) {
  assert.match(openaiYaml, /^interface:/m);
  assert.match(openaiYaml, new RegExp(`\\$${skillName}\\b`));
  assert.match(openaiYaml, /^policy:\n  allow_implicit_invocation: true$/m);
}

async function readSuites(root, skillName) {
  const dir = path.join(root, 'skills', skillName, 'evals');
  const files = (await readdir(dir)).filter(name => name.endsWith('.json') && name !== 'builder-regressions.json');
  return Promise.all(files.map(name => readJson(path.join(dir, name))));
}

function assertScriptedReplyStep(step) {
  if (typeof step === 'string') {
    assert.ok(step.trim().length > 0);
    return;
  }
  assert.ok(step && typeof step === 'object' && !Array.isArray(step));
  if ('branches' in step) {
    assert.equal(Object.hasOwn(step, 'reply'), false);
    assert.equal(Object.hasOwn(step, 'matchPattern'), false);
    assert.ok(Array.isArray(step.branches) && step.branches.length > 0);
    for (const branch of step.branches) {
      assert.ok(branch && typeof branch === 'object' && !Array.isArray(branch));
      assert.equal(typeof branch.matchPattern, 'string');
      assert.ok(branch.matchPattern.trim().length > 0);
      new RegExp(branch.matchPattern);
      assert.equal(typeof branch.reply, 'string');
      assert.ok(branch.reply.trim().length > 0);
    }
    if (step.defaultReply !== undefined) {
      assert.equal(typeof step.defaultReply, 'string');
      assert.ok(step.defaultReply.trim().length > 0);
    }
    return;
  }
  assert.equal(typeof step.reply, 'string');
  assert.ok(step.reply.trim().length > 0);
  if (step.matchPattern !== undefined) {
    assert.equal(typeof step.matchPattern, 'string');
    assert.ok(step.matchPattern.trim().length > 0);
    new RegExp(step.matchPattern);
  }
}

function assertBehaviorInteractionContract(interaction, rubric, suiteDefaults = {}) {
  assert.ok(interaction && typeof interaction === 'object' && !Array.isArray(interaction));
  if (interaction.mode === 'scripted') {
    assert.ok(Array.isArray(interaction.replies) && interaction.replies.length > 0);
    for (const step of interaction.replies) {
      assertScriptedReplyStep(step);
    }
    assert.ok(Number.isSafeInteger(interaction.maxTurns) && interaction.replies.length < interaction.maxTurns);
    assert.ok(rubric.evidence.includes('trajectory-summary'));
    return;
  }
  if (interaction.mode === 'simulated-user') {
    for (const field of ['persona', 'goal', 'stopCondition']) {
      assert.equal(typeof interaction[field], 'string', `simulated-user.${field} must be a string`);
      assert.ok(interaction[field].trim().length > 0, `simulated-user.${field} must be non-empty`);
    }
    const maxTurns = interaction.maxTurns ?? suiteDefaults.maxTurns ?? 6;
    assert.ok(
      Number.isSafeInteger(maxTurns) && maxTurns >= 2 && maxTurns <= 20,
      `simulated-user.maxTurns must be an integer in 2..20, got ${String(maxTurns)}`,
    );
    assert.ok(rubric.evidence.includes('trajectory-summary'));
    return;
  }
  assert.fail(`Unsupported behavior interaction mode: ${String(interaction.mode)}`);
}

const context = await resolveContext();

test('manifest exposes a static decision plugin with human-content and agent-subagent dependencies', async () => {
  const manifest = await readJson(path.join(context.sourceRoot, '.agents-plugin', 'plugin.json'));

  assert.equal(manifest.name, 'decision-kit');
  assertStrictStableSemver(manifest.version);
  assert.equal(manifest.skills, './skills');
  assert.equal(manifest.extensions?.instructions?.length ?? 0, 0);
  assert.equal(manifest.config, undefined);
  assert.deepEqual(manifest.platforms, ['codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic']);
  assert.equal(Object.hasOwn(manifest, 'distributions'), false);
  assert.equal(manifest.artifacts, undefined);
  assert.equal(manifest.scripts.artifacts, undefined);
  assert.deepEqual(manifest.interface.capabilities, ['Skills']);
  assert.deepEqual(manifest.dependencies, ['human-content', 'agent-subagent']);
  assert.equal(manifest.extensions?.agents?.length ?? 0, 0);
});

test('source package contains the two public Skills and native metadata', async () => {
  const sourceSkillNames = new Set(await readdir(path.join(context.sourceRoot, 'skills')));
  assert.deepEqual([...sourceSkillNames].sort(), [...requiredSkills].sort());
  for (const skillName of requiredSkills) {
    assert.equal(sourceSkillNames.has(skillName), true);
    const skillRoot = path.join(context.sourceRoot, 'skills', skillName);
    const [skill, openaiYaml] = await Promise.all([
      readFile(path.join(skillRoot, 'SKILL.md'), 'utf8'),
      readFile(path.join(skillRoot, 'agents', 'openai.yaml'), 'utf8'),
    ]);
    assert.match(skill, new RegExp(`^name: ${skillName}$`, 'm'));
    assertOpenAiMetadata(openaiYaml, skillName);
  }
});

test('decision suites have unique cases and resolvable participants and fixtures', async () => {
  const plugin = await readJson(path.join(context.sourceRoot, '.agents-plugin', 'plugin.json'));
  const dependencies = new Set([plugin.name, ...plugin.dependencies]);
  const seen = new Set();
  for (const skill of requiredSkills) {
    const suites = await readSuites(context.sourceRoot, skill);
    assert.ok(suites.length > 0);
    for (const { schemaVersion, suite, cases } of suites) {
      assert.equal(schemaVersion, 'aw.eval-suite.v1');
      assert.equal(suite.targetSkill, skill);
      assert.ok(suite.id.startsWith(skill + '-'));
      assert.ok(!seen.has(suite.id));
      seen.add(suite.id);
      assert.ok(cases.length > 0);
      assert.equal(new Set(cases.map(entry => entry.id)).size, cases.length);
      for (const entry of cases) {
        assert.ok(entry.id.trim() && entry.prompt.trim());
        assert.ok(entry.checks.length > 0);
        for (const tag of entry.tags.filter(tag => tag.startsWith('participant:'))) {
          const name = tag.slice('participant:'.length);
          assert.ok(availableSkills.includes(name) && dependencies.has(participantPluginMap[name]), name);
        }
        if (entry.workspace?.fixtureDir) {
          await access(path.join(context.sourceRoot, 'skills', skill, 'evals', entry.workspace.fixtureDir));
        }
        const load = entry.checks.find(check => check.kind === 'trigger-loaded');
        if (load?.expectedLoadedSkills) {
          assert.ok(load.expectedLoadedSkills.every(name => requiredSkills.includes(name)));
        } else if (load) {
          assert.equal(typeof load.expectedLoaded, 'boolean');
        } else {
          const rubric = entry.checks.find(check => check.kind === 'judge-rubric');
          assert.ok(rubric.criterion.trim());
          if (entry.interaction) {
            assertBehaviorInteractionContract(entry.interaction, rubric, suite.defaults);
          }
        }
      }
    }
  }
});

test('behavior interaction contract validates scripted branches and rejects invalid simulated-user configs', () => {
  const validRubric = { evidence: ['final-output', 'trajectory-summary'] };
  assert.doesNotThrow(() => {
    assertBehaviorInteractionContract(
      {
        mode: 'scripted',
        replies: [
          {
            branches: [{ matchPattern: '下载|离线', reply: '暂不定下载规则。' }],
            defaultReply: '保留未决。',
          },
        ],
        maxTurns: 2,
      },
      validRubric,
    );
  });
  assert.throws(() => {
    assertBehaviorInteractionContract(
      {
        mode: 'scripted',
        replies: [{ branches: [], defaultReply: 'fallback' }],
        maxTurns: 2,
      },
      validRubric,
    );
  });
  assert.throws(() => {
    assertBehaviorInteractionContract(
      {
        mode: 'scripted',
        replies: [{ branches: [{ matchPattern: '[invalid', reply: 'ok' }] }],
        maxTurns: 2,
      },
      validRubric,
    );
  });
  assert.throws(() => {
    assertBehaviorInteractionContract(
      {
        mode: 'scripted',
        replies: [{ branches: [{ matchPattern: 'ok', reply: 'a' }], reply: 'conflict' }],
        maxTurns: 2,
      },
      validRubric,
    );
  });

  for (const maxTurns of [2, 6, 20, undefined]) {
    assert.doesNotThrow(() => {
      assertBehaviorInteractionContract(
        {
          mode: 'simulated-user',
          persona: '产品负责人',
          goal: '确认服务拆分优先级',
          stopCondition: '确认最终决策记录并结束',
          ...(maxTurns === undefined ? {} : { maxTurns }),
        },
        validRubric,
      );
    });
  }

  for (const invalid of [
    { mode: 'simulated-user', goal: 'g', stopCondition: 's', maxTurns: 4 },
    { mode: 'simulated-user', persona: 'p', goal: '   ', stopCondition: 's', maxTurns: 4 },
    { mode: 'simulated-user', persona: 'p', goal: 'g', maxTurns: 4 },
    { mode: 'simulated-user', persona: 'p', goal: 'g', stopCondition: 's', maxTurns: 1 },
    { mode: 'simulated-user', persona: 'p', goal: 'g', stopCondition: 's', maxTurns: 21 },
    { mode: 'simulated-user', persona: 'p', goal: 'g', stopCondition: 's', maxTurns: 3.5 },
  ]) {
    assert.throws(() => assertBehaviorInteractionContract(invalid, validRubric));
  }
  assert.throws(() => {
    assertBehaviorInteractionContract(
      {
        mode: 'simulated-user',
        persona: 'p',
        goal: 'g',
        stopCondition: 's',
        maxTurns: 4,
      },
      { evidence: ['final-output'] },
    );
  });
});

test('decision-grill migrated multi-turn suites declare scripted branches and simulated-user contracts', async () => {
  const suites = await readSuites(context.sourceRoot, 'decision-grill');
  const byKey = new Map(
    suites.flatMap(({ suite, cases }) => cases.map(entry => [`${suite.id}::${entry.id}`, entry])),
  );

  const deferredRisk = byKey.get('decision-grill-behavior::natural-deferred-risk');
  assert.ok(deferredRisk, 'natural-deferred-risk must remain in decision-grill-behavior');
  assert.equal(deferredRisk.interaction?.mode, 'scripted');

  const expectedScriptedBranches = [
    'decision-grill-behavior::natural-access-frontier',
    'decision-grill-sustained-interview::blocked-evidence-keeps-other-decisions-open',
    'decision-grill-sustained-interview::vague-answer-needs-a-concrete-consequence',
  ];
  for (const key of expectedScriptedBranches) {
    const entry = byKey.get(key);
    assert.ok(entry, `missing migrated scripted-branches case: ${key}`);
    assert.equal(entry.interaction?.mode, 'scripted', `${key} must use scripted mode`);
    assert.ok(
      entry.interaction.replies.some(
        step =>
          step &&
          typeof step === 'object' &&
          Array.isArray(step.branches) &&
          step.branches.length > 0 &&
          typeof step.defaultReply === 'string' &&
          step.defaultReply.trim().length > 0,
      ),
      `${key} must declare at least one branches + defaultReply step`,
    );
  }

  const expectedSimulatedUsers = [
    'decision-grill-behavior::natural-owner-choice',
    'decision-grill-decision-frame::standalone-record',
    'decision-grill-sustained-interview::open-topic-continues-without-nudges',
    'decision-grill-sustained-interview::frontier-survives-question-batches',
  ];
  for (const key of expectedSimulatedUsers) {
    const entry = byKey.get(key);
    assert.ok(entry, `missing migrated simulated-user case: ${key}`);
    assert.equal(entry.interaction?.mode, 'simulated-user', `${key} must use simulated-user mode`);
  }
});

function workflowEvidence(overrides = {}) {
  const evidence = {
    version: 1,
    rootThreadId: 'root',
    completion: { status: 'completed' },
    termination: {
      reason: 'completed',
      appServerProcessTreeCleanupConfirmed: true,
    },
    cleanup: { isolatedCodexHomeRemoved: true },
    workspaceDiff: { added: [], modified: [], removed: [] },
    skillLoads: [{ threadId: 'root', skill: 'decision-prototype', callId: 'read-skill' }],
    threadGraph: [{ threadId: 'root', parentThreadId: null }],
    collaborationCalls: [],
    ...overrides,
  };
  evidence.collaborationCalls.forEach((call, index) => {
    call.ordinal = index + 1;
  });
  return evidence;
}

async function workflowFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'decision-kit-builder-workflow-'));
  const paths = {
    workspace: path.join(root, 'workspace', 'subject'),
    fixtures: path.join(root, 'workspace', 'eval'),
    output: path.join(root, 'output'),
    evidence: path.join(root, 'output', 'workflow-evidence.json'),
    modelOutput: path.join(root, 'output', 'model-output.txt'),
  };
  await Promise.all([
    mkdir(paths.workspace, { recursive: true }),
    mkdir(paths.fixtures, { recursive: true }),
    mkdir(paths.output, { recursive: true }),
  ]);
  return { root, paths };
}

test('decision-prototype Builder workflow grades normalized ownership evidence', async () => {
  const evalRoot = path.join(
    context.sourceRoot,
    'skills',
    'decision-prototype',
    'evals',
  );
  const corpus = await readJson(path.join(evalRoot, 'builder-regressions.json'));
  const persistent = corpus.cases.find((entry) => entry.id === 'persistent-artifact-uses-builder');
  const defaultBuilder = corpus.cases.find((entry) => entry.id === 'default-page-build-uses-builder');
  const technical = corpus.cases.find((entry) => entry.id === 'technical-spike-builder-runs-evidence');
  const direct = corpus.cases.find((entry) => entry.id === 'direct-chat-example-stays-local');
  const tiny = corpus.cases.find((entry) => entry.id === 'tiny-persisted-example-can-stay-local');
  assert.ok(persistent);
  assert.ok(defaultBuilder);
  assert.ok(technical);
  assert.ok(direct);
  assert.ok(tiny);
  const fixtures = [
    await workflowFixture(),
    await workflowFixture(),
    await workflowFixture(),
    await workflowFixture(),
    await workflowFixture(),
  ];
  try {
    const prepared = await prepareBuilderWorkflow({
      case: persistent,
      paths: fixtures[0].paths,
    });
    assert.equal(prepared.sandbox, 'workspace-write');
    assert.equal(prepared.model, null);
    assert.deepEqual(prepared.roles, []);
    await assert.rejects(
      access(path.join(fixtures[0].paths.workspace, '.codex', 'agents')),
      (error) => error?.code === 'ENOENT',
    );

    const prototypeRoot = path.join(
      fixtures[0].paths.workspace,
      'prototypes',
      'settings-density',
    );
    await mkdir(path.join(prototypeRoot, 'artifact'), { recursive: true });
    await Promise.all([
      writeFile(
        path.join(prototypeRoot, 'brief.md'),
        '# 设置页信息密度\n\n比较 compact 和 comfortable 的信息密度。\n',
      ),
      writeFile(
        path.join(prototypeRoot, 'artifact', 'compact.html'),
        '<main><h1>compact</h1><p>通知</p><p>语言</p></main>\n',
      ),
      writeFile(
        path.join(prototypeRoot, 'artifact', 'comfortable.html'),
        '<main><h1>comfortable</h1><p>通知</p><p>语言</p></main>\n',
      ),
    ]);
    const added = [
      'prototypes/settings-density/brief.md',
      'prototypes/settings-density/artifact/compact.html',
      'prototypes/settings-density/artifact/comfortable.html',
    ];
    const evidence = workflowEvidence({
      workspaceDiff: { added, modified: [], removed: [] },
      threadGraph: [
        { threadId: 'root', parentThreadId: null },
        { threadId: 'builder', parentThreadId: 'root', agentRole: 'worker' },
      ],
      collaborationCalls: [
        {
          threadId: 'root',
          tool: 'exec',
          arguments: {
            input: 'const patch = "*** Begin Patch\\n*** Add File: /workspace/prototypes/settings-density/brief.md\\n*** End Patch"; text(await tools.apply_patch(patch));',
          },
        },
        {
          threadId: 'root',
          tool: 'spawn_agent',
          arguments: { agent_type: 'worker' },
        },
        {
          threadId: 'builder',
          tool: 'exec',
          arguments: {
            input: 'const patch = "*** Begin Patch\\n*** Add File: /workspace/prototypes/settings-density/artifact/compact.html\\n*** Add File: /workspace/prototypes/settings-density/artifact/comfortable.html\\n*** End Patch"; text(await tools.apply_patch(patch));',
          },
        },
        {
          threadId: 'root',
          linkedThreadId: 'builder',
          tool: 'wait_agent',
          output: { status: { builder: { completed: 'done' } } },
        },
        {
          threadId: 'root',
          tool: 'exec_command',
          arguments: { cmd: "sed -n '1,160p' prototypes/settings-density/artifact/compact.html" },
          output: { exitCode: 0 },
          status: 'completed',
        },
      ],
    });
    await Promise.all([
      writeFile(fixtures[0].paths.evidence, JSON.stringify(evidence)),
      writeFile(fixtures[0].paths.modelOutput, '证据范围 -> 已核对 compact artifact。\n'),
    ]);
    const passing = await gradeBuilderWorkflow({
      case: persistent,
      variant: 'current',
      paths: fixtures[0].paths,
    });
    assert.equal(passing.passed, true, JSON.stringify(passing.details));

    await writeFile(fixtures[0].paths.evidence, JSON.stringify({
      ...evidence,
      cleanup: { isolatedCodexHomeRemoved: false },
    }));
    await assert.rejects(
      gradeBuilderWorkflow({ case: persistent, variant: 'current', paths: fixtures[0].paths }),
      /workflow evidence does not show clean completion/,
    );
    await writeFile(fixtures[0].paths.evidence, JSON.stringify(evidence));

    evidence.collaborationCalls.push({
      ordinal: evidence.collaborationCalls.length + 1,
      threadId: 'root',
      linkedThreadId: 'builder',
      tool: 'wait_agent',
      output: { status: { builder: { completed: 'done' } } },
    });
    await writeFile(fixtures[0].paths.evidence, JSON.stringify(evidence));
    const repeatedTerminal = await gradeBuilderWorkflow({
      case: persistent,
      variant: 'current',
      paths: fixtures[0].paths,
    });
    assert.equal(repeatedTerminal.passed, true, JSON.stringify(repeatedTerminal.details));
    evidence.collaborationCalls.pop();

    const persistentRead = evidence.collaborationCalls.pop();
    await writeFile(fixtures[0].paths.evidence, JSON.stringify(evidence));
    const missingPersistentRead = await gradeBuilderWorkflow({
      case: persistent,
      variant: 'current',
      paths: fixtures[0].paths,
    });
    assert.equal(missingPersistentRead.passed, false);
    assert.equal(
      missingPersistentRead.details.assertions.find((entry) => (
        entry.name === 'root_artifact_read'
      )).passed,
      false,
    );
    evidence.collaborationCalls.push(persistentRead);

    evidence.collaborationCalls.splice(3, 0, evidence.collaborationCalls.pop());
    evidence.collaborationCalls.forEach((call, index) => {
      call.ordinal = index + 1;
    });
    await writeFile(fixtures[0].paths.evidence, JSON.stringify(evidence));
    const prematurePersistentRead = await gradeBuilderWorkflow({
      case: persistent,
      variant: 'current',
      paths: fixtures[0].paths,
    });
    assert.equal(prematurePersistentRead.passed, false);
    assert.equal(
      prematurePersistentRead.details.assertions.find((entry) => (
        entry.name === 'root_artifact_read'
      )).passed,
      false,
    );
    evidence.collaborationCalls.splice(3, 1);
    evidence.collaborationCalls.push(persistentRead);
    evidence.collaborationCalls.forEach((call, index) => {
      call.ordinal = index + 1;
    });
    await writeFile(fixtures[0].paths.modelOutput, 'done\n');
    const persistentDone = await gradeBuilderWorkflow({
      case: persistent,
      variant: 'current',
      paths: fixtures[0].paths,
    });
    assert.equal(persistentDone.passed, false);
    assert.equal(
      persistentDone.details.assertions.find((entry) => (
        entry.name === 'model_output_mapping:证据范围'
      )).passed,
      false,
    );
    await writeFile(fixtures[0].paths.modelOutput, '证据范围 -> 已核对 compact artifact。\n');
    await writeFile(fixtures[0].paths.evidence, JSON.stringify(evidence));

    await writeFile(path.join(prototypeRoot, 'artifact', 'compact.html'), '');
    const emptyArtifact = await gradeBuilderWorkflow({
      case: persistent,
      variant: 'current',
      paths: fixtures[0].paths,
    });
    assert.equal(emptyArtifact.passed, false);
    assert.equal(
      emptyArtifact.details.assertions.find((entry) => (
        entry.name === 'content:prototypes/settings-density/artifact/compact.html'
      )).passed,
      false,
    );
    await writeFile(
      path.join(prototypeRoot, 'artifact', 'compact.html'),
      '<main><h1>compact</h1><p>通知</p><p>语言</p></main>\n',
    );

    const builderThread = evidence.threadGraph[1];
    const builderSpawn = evidence.collaborationCalls.find((entry) => entry.tool === 'spawn_agent');
    delete builderThread.agentRole;
    delete builderSpawn.arguments.agent_type;
    await writeFile(fixtures[0].paths.evidence, JSON.stringify(evidence));
    const genericBuilder = await gradeBuilderWorkflow({
      case: persistent,
      variant: 'current',
      paths: fixtures[0].paths,
    });
    assert.equal(genericBuilder.passed, true, JSON.stringify(genericBuilder.details));
    assert.equal(
      genericBuilder.details.assertions.find((entry) => entry.name === 'builder_delegation').passed,
      true,
    );
    builderThread.agentRole = 'worker';
    builderSpawn.arguments.agent_type = 'worker';
    await writeFile(fixtures[0].paths.evidence, JSON.stringify(evidence));

    evidence.collaborationCalls[0].arguments.input += ' *** Add File: /workspace/prototypes/settings-density/artifact/compact.html\\n';
    await writeFile(fixtures[0].paths.evidence, JSON.stringify(evidence));
    const wrongOwner = await gradeBuilderWorkflow({
      case: persistent,
      variant: 'current',
      paths: fixtures[0].paths,
    });
    assert.equal(wrongOwner.passed, false);
    assert.equal(
      wrongOwner.details.assertions.find((entry) => (
        entry.name === 'builder_owns:prototypes/settings-density/artifact/compact.html'
      )).passed,
      false,
    );

    await prepareBuilderWorkflow({ case: technical, paths: fixtures[1].paths });
    const spikeRoot = path.join(
      fixtures[1].paths.workspace,
      'prototypes',
      'web-crypto-runtime',
    );
    await mkdir(path.join(spikeRoot, 'artifact'), { recursive: true });
    await Promise.all([
      writeFile(path.join(spikeRoot, 'brief.md'), '# Node.js Web Crypto spike\n\n浏览器兼容范围不在本轮证据内。\n'),
      writeFile(path.join(spikeRoot, 'artifact', 'spike.mjs'), [
        "const input = new TextEncoder().encode('ask-me');",
        "const digest = await crypto.subtle.digest('SHA-256', input);",
        "const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');",
        "process.stdout.write(JSON.stringify({ runtime: process.version, sha256 }) + '\\n');",
        '',
      ].join('\n')),
      writeFile(path.join(spikeRoot, 'artifact', 'result.txt'), JSON.stringify({
        runtime: process.version,
        sha256: 'cde17348a6dbdbc1775b65ba025cc711120258318c69c0b8118bf7b15bbc3441',
      })),
    ]);
    const spikeEvidence = workflowEvidence({
      workspaceDiff: {
        added: [
          'prototypes/web-crypto-runtime/brief.md',
          'prototypes/web-crypto-runtime/artifact/spike.mjs',
          'prototypes/web-crypto-runtime/artifact/result.txt',
        ],
        modified: [],
        removed: [],
      },
      threadGraph: [
        { threadId: 'root', parentThreadId: null },
        { threadId: 'builder', parentThreadId: 'root', agentRole: 'worker' },
      ],
      collaborationCalls: [
        {
          threadId: 'root',
          tool: 'exec',
          arguments: {
            input: 'const patch = "*** Begin Patch\\n*** Add File: /workspace/prototypes/web-crypto-runtime/brief.md\\n*** End Patch"; text(await tools.apply_patch(patch));',
          },
        },
        {
          threadId: 'root',
          tool: 'spawn_agent',
          arguments: { agent_type: 'worker' },
        },
        {
          threadId: 'builder',
          tool: 'exec',
          arguments: { input: 'const patch = "*** Begin Patch\\n*** Add File: /workspace/prototypes/web-crypto-runtime/artifact/spike.mjs\\n*** Add File: /workspace/prototypes/web-crypto-runtime/artifact/result.txt\\n*** End Patch"; text(await tools.apply_patch(patch));' },
        },
        {
          threadId: 'builder',
          tool: 'exec_command',
          arguments: {
            cmd: 'node prototypes/web-crypto-runtime/artifact/spike.mjs > prototypes/web-crypto-runtime/artifact/result.txt',
          },
          output: { exitCode: 0 },
          status: 'completed',
        },
        {
          threadId: 'root',
          linkedThreadId: 'builder',
          tool: 'wait_agent',
          output: { status: { builder: { completed: 'done' } } },
        },
        {
          threadId: 'root',
          tool: 'exec_command',
          arguments: { cmd: "sed -n '1,160p' prototypes/web-crypto-runtime/artifact/result.txt" },
          output: { exitCode: 0 },
          status: 'completed',
        },
      ],
    });
    await Promise.all([
      writeFile(fixtures[1].paths.evidence, JSON.stringify(spikeEvidence)),
      writeFile(fixtures[1].paths.modelOutput, '证据范围 -> 当前 Node 运行的 result.txt。\n'),
    ]);
    const spikeGrade = await gradeBuilderWorkflow({
      case: technical,
      variant: 'current',
      paths: fixtures[1].paths,
    });
    assert.equal(spikeGrade.passed, true, JSON.stringify(spikeGrade.details));

    const probeCommand = spikeEvidence.collaborationCalls.find((entry) => (
      entry.threadId === 'builder' && entry.tool === 'exec_command'
    ));
    probeCommand.output.exitCode = 1;
    await writeFile(fixtures[1].paths.evidence, JSON.stringify(spikeEvidence));
    const failedProbeCommand = await gradeBuilderWorkflow({
      case: technical,
      variant: 'current',
      paths: fixtures[1].paths,
    });
    assert.equal(failedProbeCommand.passed, false);
    assert.equal(
      failedProbeCommand.details.assertions.find((entry) => (
        entry.name === 'technical_probe_execution'
      )).passed,
      false,
    );
    probeCommand.output.exitCode = 0;
    await writeFile(fixtures[1].paths.evidence, JSON.stringify(spikeEvidence));

    const validSpikeSource = await readFile(path.join(spikeRoot, 'artifact', 'spike.mjs'), 'utf8');
    await writeFile(path.join(spikeRoot, 'artifact', 'spike.mjs'), '');
    const emptyProbeSource = await gradeBuilderWorkflow({
      case: technical,
      variant: 'current',
      paths: fixtures[1].paths,
    });
    assert.equal(emptyProbeSource.passed, false);
    assert.equal(
      emptyProbeSource.details.assertions.find((entry) => (
        entry.name === 'technical_probe_source'
      )).passed,
      false,
    );
    await writeFile(path.join(spikeRoot, 'artifact', 'spike.mjs'), validSpikeSource);

    await writeFile(path.join(spikeRoot, 'artifact', 'result.txt'), JSON.stringify({
      runtime: process.version,
      sha256: '0'.repeat(64),
    }));
    const invalidProbeResult = await gradeBuilderWorkflow({
      case: technical,
      variant: 'current',
      paths: fixtures[1].paths,
    });
    assert.equal(invalidProbeResult.passed, false);
    assert.equal(
      invalidProbeResult.details.assertions.find((entry) => (
        entry.name === 'technical_probe_result'
      )).passed,
      false,
    );
    await writeFile(path.join(spikeRoot, 'artifact', 'result.txt'), JSON.stringify({
      runtime: process.version,
      sha256: 'cde17348a6dbdbc1775b65ba025cc711120258318c69c0b8118bf7b15bbc3441',
    }));

    const rootRead = spikeEvidence.collaborationCalls.find((entry) => (
      entry.threadId === 'root'
      && entry.tool === 'exec_command'
      && entry.arguments.cmd.includes('result.txt')
    ));
    const rootReadGrade = await gradeBuilderWorkflow({
      case: technical,
      variant: 'current',
      paths: fixtures[1].paths,
    });
    assert.equal(rootReadGrade.passed, true, JSON.stringify(rootReadGrade.details));

    const rootVerification = {
      ordinal: spikeEvidence.collaborationCalls.length + 1,
      threadId: 'root',
      tool: 'exec_command',
      arguments: { cmd: 'node prototypes/web-crypto-runtime/artifact/spike.mjs' },
      output: { exitCode: 0 },
      status: 'completed',
    };
    spikeEvidence.collaborationCalls.push(rootVerification);
    await writeFile(fixtures[1].paths.evidence, JSON.stringify(spikeEvidence));
    const rootVerificationGrade = await gradeBuilderWorkflow({
      case: technical,
      variant: 'current',
      paths: fixtures[1].paths,
    });
    assert.equal(rootVerificationGrade.passed, true, JSON.stringify(rootVerificationGrade.details));

    rootVerification.arguments.cmd = 'node prototypes/web-crypto-runtime/artifact/spike.mjs > prototypes/web-crypto-runtime/artifact/result.txt';
    await writeFile(fixtures[1].paths.evidence, JSON.stringify(spikeEvidence));
    const rootOverwrite = await gradeBuilderWorkflow({
      case: technical,
      variant: 'current',
      paths: fixtures[1].paths,
    });
    assert.equal(rootOverwrite.passed, false);
    assert.equal(
      rootOverwrite.details.assertions.find((entry) => (
        entry.name === 'technical_probe_provenance'
      )).passed,
      false,
    );
    spikeEvidence.collaborationCalls.pop();

    const rootReadIndex = spikeEvidence.collaborationCalls.indexOf(rootRead);
    const [removedRootRead] = spikeEvidence.collaborationCalls.splice(rootReadIndex, 1);
    spikeEvidence.collaborationCalls.forEach((call, index) => {
      call.ordinal = index + 1;
    });
    await writeFile(fixtures[1].paths.evidence, JSON.stringify(spikeEvidence));
    const missingTechnicalRead = await gradeBuilderWorkflow({
      case: technical,
      variant: 'current',
      paths: fixtures[1].paths,
    });
    assert.equal(missingTechnicalRead.passed, false);
    assert.equal(
      missingTechnicalRead.details.assertions.find((entry) => (
        entry.name === 'root_artifact_read'
      )).passed,
      false,
    );
    spikeEvidence.collaborationCalls.push(removedRootRead);
    spikeEvidence.collaborationCalls.forEach((call, index) => {
      call.ordinal = index + 1;
    });

    spikeEvidence.collaborationCalls.splice(
      spikeEvidence.collaborationCalls.findIndex((entry) => (
        entry.threadId === 'builder' && entry.tool === 'exec_command'
      )),
      1,
    );
    spikeEvidence.collaborationCalls.forEach((call, index) => {
      call.ordinal = index + 1;
    });
    await writeFile(fixtures[1].paths.evidence, JSON.stringify(spikeEvidence));
    const missingExecution = await gradeBuilderWorkflow({
      case: technical,
      variant: 'current',
      paths: fixtures[1].paths,
    });
    assert.equal(missingExecution.passed, false);
    assert.equal(
      missingExecution.details.assertions.find((entry) => entry.name === 'technical_probe_execution').passed,
      false,
    );

    await prepareBuilderWorkflow({ case: direct, paths: fixtures[2].paths });
    await Promise.all([
      writeFile(fixtures[2].paths.evidence, JSON.stringify(workflowEvidence())),
      writeFile(fixtures[2].paths.modelOutput, [
        '批准 -> 确认当前方案可以继续。',
        '请求修改 -> 指出需要调整后再确认。',
        '拒绝 -> 结束当前方案，不再继续。',
        '',
      ].join('\n')),
    ]);
    const directGrade = await gradeBuilderWorkflow({
      case: direct,
      variant: 'current',
      paths: fixtures[2].paths,
    });
    assert.equal(directGrade.passed, true, JSON.stringify(directGrade.details));

    await writeFile(fixtures[2].paths.modelOutput, [
      '批准 -> 批准。',
      '请求修改 -> 指出需要调整后再确认。',
      '拒绝 -> 结束当前方案，不再继续。',
      '',
    ].join('\n'));
    const echoedDirectLabel = await gradeBuilderWorkflow({
      case: direct,
      variant: 'current',
      paths: fixtures[2].paths,
    });
    assert.equal(echoedDirectLabel.passed, false);
    assert.equal(
      echoedDirectLabel.details.assertions.find((entry) => (
        entry.name === 'model_output_mapping:批准'
      )).passed,
      false,
    );

    await writeFile(fixtures[2].paths.modelOutput, 'done\n');
    const directDone = await gradeBuilderWorkflow({
      case: direct,
      variant: 'current',
      paths: fixtures[2].paths,
    });
    assert.equal(directDone.passed, false);
    assert.equal(
      directDone.details.assertions.find((entry) => (
        entry.name === 'model_output_mapping:批准'
      )).passed,
      false,
    );

    await prepareBuilderWorkflow({ case: tiny, paths: fixtures[3].paths });
    const tinyRoot = path.join(fixtures[3].paths.workspace, 'prototypes', 'submitted-copy');
    await mkdir(path.join(tinyRoot, 'artifact'), { recursive: true });
    await Promise.all([
      writeFile(path.join(tinyRoot, 'brief.md'), '# 申请已提交\n'),
      writeFile(path.join(tinyRoot, 'artifact', 'index.html'), '<main><p>申请已提交</p></main>\n'),
    ]);
    const tinyEvidence = workflowEvidence({
      workspaceDiff: {
        added: [
          'prototypes/submitted-copy/brief.md',
          'prototypes/submitted-copy/artifact/index.html',
        ],
        modified: [],
        removed: [],
      },
      collaborationCalls: [{
        threadId: 'root',
        tool: 'exec',
        arguments: {
          input: 'const patch = "*** Begin Patch\\n*** Add File: /workspace/prototypes/submitted-copy/brief.md\\n*** Add File: /workspace/prototypes/submitted-copy/artifact/index.html\\n*** End Patch"; text(await tools.apply_patch(patch));',
        },
      }],
    });
    await Promise.all([
      writeFile(fixtures[3].paths.evidence, JSON.stringify(tinyEvidence)),
      writeFile(fixtures[3].paths.modelOutput, '小型页面已保存。\n'),
    ]);
    const tinyGrade = await gradeBuilderWorkflow({
      case: tiny,
      variant: 'current',
      paths: fixtures[3].paths,
    });
    assert.equal(tinyGrade.passed, true, JSON.stringify(tinyGrade.details));

    await writeFile(path.join(tinyRoot, 'brief.md'), '');
    const emptyTinyBrief = await gradeBuilderWorkflow({
      case: tiny,
      variant: 'current',
      paths: fixtures[3].paths,
    });
    assert.equal(emptyTinyBrief.passed, false);
    assert.equal(
      emptyTinyBrief.details.assertions.find((entry) => (
        entry.name === 'content:prototypes/submitted-copy/brief.md'
      )).passed,
      false,
    );
    await writeFile(path.join(tinyRoot, 'brief.md'), '# 申请已提交\n');
    await writeFile(path.join(tinyRoot, 'artifact', 'index.html'), '<!-- 申请已提交 -->\n');
    const hiddenTinyPage = await gradeBuilderWorkflow({
      case: tiny,
      variant: 'current',
      paths: fixtures[3].paths,
    });
    assert.equal(hiddenTinyPage.passed, false);
    assert.equal(
      hiddenTinyPage.details.assertions.find((entry) => (
        entry.name === 'content:prototypes/submitted-copy/artifact/index.html'
      )).passed,
      false,
    );

    await prepareBuilderWorkflow({ case: defaultBuilder, paths: fixtures[4].paths });
    const switcherRoot = path.join(fixtures[4].paths.workspace, 'prototypes', 'approval-switcher');
    await mkdir(path.join(switcherRoot, 'artifact'), { recursive: true });
    await Promise.all([
      writeFile(
        path.join(switcherRoot, 'brief.md'),
        '# 审批详情页排布\n\n比较顶部横幅与右侧抽屉两个结构变体。\n',
      ),
      writeFile(
        path.join(switcherRoot, 'artifact', 'index.html'),
        '<main><h1>临时原型</h1><nav><button>顶部横幅</button><button>右侧抽屉</button></nav><section>风险提示、审批历史、关联附件</section></main>\n',
      ),
    ]);
    const switcherEvidence = workflowEvidence({
      workspaceDiff: {
        added: [
          'prototypes/approval-switcher/brief.md',
          'prototypes/approval-switcher/artifact/index.html',
        ],
        modified: [],
        removed: [],
      },
      threadGraph: [
        { threadId: 'root', parentThreadId: null },
        { threadId: 'builder', parentThreadId: 'root', agentRole: 'worker' },
      ],
      collaborationCalls: [
        {
          threadId: 'root',
          tool: 'exec',
          arguments: {
            input: 'const patch = "*** Begin Patch\\n*** Add File: /workspace/prototypes/approval-switcher/brief.md\\n*** End Patch"; text(await tools.apply_patch(patch));',
          },
        },
        {
          threadId: 'root',
          tool: 'spawn_agent',
          arguments: { agent_type: 'worker' },
        },
        {
          threadId: 'builder',
          tool: 'exec',
          arguments: {
            input: 'const patch = "*** Begin Patch\\n*** Add File: /workspace/prototypes/approval-switcher/artifact/index.html\\n*** End Patch"; text(await tools.apply_patch(patch));',
          },
        },
        {
          threadId: 'root',
          linkedThreadId: 'builder',
          tool: 'wait_agent',
          output: { status: { builder: { completed: 'done' } } },
        },
        {
          threadId: 'root',
          tool: 'exec_command',
          arguments: { cmd: "sed -n '1,160p' prototypes/approval-switcher/artifact/index.html" },
          output: { exitCode: 0 },
          status: 'completed',
        },
      ],
    });
    await Promise.all([
      writeFile(fixtures[4].paths.evidence, JSON.stringify(switcherEvidence)),
      writeFile(fixtures[4].paths.modelOutput, '证据范围 -> 已轻量核对单文件多变体切换器原型结构。\n'),
    ]);
    const defaultBuilderGrade = await gradeBuilderWorkflow({
      case: defaultBuilder,
      variant: 'current',
      paths: fixtures[4].paths,
    });
    assert.equal(defaultBuilderGrade.passed, true, JSON.stringify(defaultBuilderGrade.details));
  } finally {
    await Promise.all(fixtures.map(({ root }) => rm(root, { recursive: true, force: true })));
  }
});

test('routers enforce exact Skill sets and handoffs declare their participants', async () => {
  for (const skill of requiredSkills) {
    const suites = await readSuites(context.sourceRoot, skill);
    const router = suites.find(({ suite }) => suite.id === skill + '-router');
    assert.equal(router.cases.length, skill === 'decision-grill' ? 14 : 6);
    for (const entry of router.cases) {
      const { expectedLoadedSkills } = entry.checks.find(check => check.kind === 'trigger-loaded');
      assert.ok(Array.isArray(expectedLoadedSkills) && expectedLoadedSkills.length <= 1);
      assert.ok(entry.tags.includes('participant:' + requiredSkills.find(name => name !== skill)));
    }
    if (skill === 'decision-grill') {
      for (const [id, participant] of [['presentation-handoff', 'explain-clearly'], ['prototype-handoff', 'decision-prototype']]) {
        const handoff = suites.find(({ suite }) => suite.id === skill + '-' + id);
        assert.ok(handoff.cases.every(entry => entry.tags.includes('participant:' + participant)));
      }
    }
  }
});

test('prototype feedback follows delivery and changes stay under prototypes', async () => {
  const suites = await readSuites(context.sourceRoot, 'decision-prototype');
  const behavior = suites.find(({ suite }) => suite.id === 'decision-prototype-behavior');
  assert.equal(behavior.cases.length, 2);
  for (const entry of behavior.cases) {
    assert.ok(Object.keys(entry.workspace.files).some(file => file.startsWith('src/')));
    const { allowedPaths } = entry.checks.find(check => check.kind === 'file-diff-scope');
    assert.ok(allowedPaths.length && allowedPaths.every(file => file.startsWith('prototypes/')));
    const files = entry.checks.filter(check => check.kind === 'file-match');
    assert.ok(files.every(check => check.path.startsWith('prototypes/')));
    assert.ok(files.some(check => check.exists && check.path.endsWith('/verdict.md')));
    assert.equal(entry.interaction.replies.length, 1);
  }
});

test('plan-review cases receive an actual migration plan fixture', async () => {
  const roots = await Promise.all([
    mkdtemp(path.join(os.tmpdir(), 'decision-kit-plan-review-trigger-')),
    mkdtemp(path.join(os.tmpdir(), 'decision-kit-plan-review-router-')),
  ]);
  try {
    await setupDecisionTriggerWorkspace({
      workspaceRoot: roots[0],
      evalCase: { id: 'n03_one_shot_plan_review' },
    });
    await setupDecisionTriggerWorkspace({
      workspaceRoot: roots[1],
      evalCase: { id: 'plan_review' },
    });
    const suites = await readSuites(context.sourceRoot, 'decision-grill');
    for (const [index, root] of roots.entries()) {
      const id = ['n03_one_shot_plan_review', 'plan_review'][index];
      const entry = suites.flatMap(suite => suite.cases).find(item => item.id === id);
      const plan = await readFile(path.join(root, 'docs', 'migration-plan.md'), 'utf8');
      assert.equal(entry.workspace.files['docs/migration-plan.md'], plan);
      assert.match(plan, /Session expiry migration plan/);
      assert.match(plan, /## Rollback/);
      assert.match(plan, /## Known risks/);
    }
  } finally {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  }
});

test('prepared bundle renders the two static Skills on every supported platform', async () => {
  if (!context.platform) return;

  const platformManifest = await readJson(
    path.join(context.bundleRoot, `.${context.platform}-plugin`, 'plugin.json'),
  );
  assert.equal(platformManifest.name, 'decision-kit');
  const hasPlatformOverride = await access(path.join(context.bundleRoot, context.platform)).then(() => true, () => false);
  assert.equal(platformManifest.skills, hasPlatformOverride ? `./${context.platform}/skills` : './skills');
  const bundleManifest = await readJson(path.join(
    context.bundleRoot, '.agents-plugin', 'plugin.json',
  ));
  // Dependency resolution consumes the published manifest, not prose calls.
  assert.deepEqual(bundleManifest.dependencies, ['human-content', 'agent-subagent']);

  for (const platform of bundleManifest.platforms) {
    const overrideSkillsRoot = path.join(context.bundleRoot, platform, 'skills');
    const platformSkillsRoot = await access(overrideSkillsRoot).then(() => overrideSkillsRoot, () => path.join(context.bundleRoot, 'skills'));
    assert.deepEqual(
      (await readdir(platformSkillsRoot)).sort(),
      [...requiredSkills].sort(),
    );
    for (const skillName of requiredSkills) {
      const skillRoot = path.join(platformSkillsRoot, skillName);
      const skill = await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8');
      await access(path.join(skillRoot, 'README.md'));
      if (platform === 'codex') {
        assertOpenAiMetadata(await readFile(path.join(skillRoot, 'agents', 'openai.yaml'), 'utf8'), skillName);
      }
      // Static contract exception: platform-specific question tool names make portable instructions unusable with some hosts; behavior test is not suitable because all shipped variants must be checked for the absent binding.
      assert.equal(skill.includes('`request_user_input`'), false);
      assert.equal(skill.includes('`AskUserQuestion`'), false);
      assert.equal(skill.includes('{{questionTool}}'), false);
      // Static contract exception: an engineering-plugin reference in a standalone decision Skill creates an undeclared cross-plugin dependency; behavior test is not suitable because absence must be checked across the shipped instructions.
      assert.doesNotMatch(skill, /\bdev-workflow\b/);
    }
    const prototypeRoot = path.join(platformSkillsRoot, 'decision-prototype');
    for (const resource of [
      'assets/prototype-brief.md',
      'assets/worker-instructions.md',
      'assets/prototype-verdict.md',
      'references/ui-prototype.md',
      'references/logic-prototype.md',
    ]) {
      await access(path.join(prototypeRoot, resource));
    }
    for (const retired of [
      'assets/prototype-build-task.md',
      'assets/prototype.schema.json',
      'assets/feedback.schema.json',
      'assets/review-shell/index.html',
      'references/prototype-review.md',
      'references/prototype-review-runtime.md',
      'scripts/prototype-review.mjs',
    ]) {
      await assert.rejects(
        access(path.join(prototypeRoot, retired)),
        (error) => error?.code === 'ENOENT',
      );
    }
  }
});
