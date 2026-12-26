import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { preparePublicClientEntry, preparePublicClientPath, preparePublicClientPaths, qualifyPublicAw } from './native-platform-public-aw.mjs';
import { qualifyRemainingPlugins, shippedDynamicPlugins } from './native-platform-public-catalog.mjs';
import { qualifyPublicPlatformCases, verifyCodexSharedProviderRemoval } from './native-platform-public-cases.mjs';
import { assertPublicStatus, expectedOpenCodeObservation, readPublicRemovedNativeScope, readPublicNativeState, readDynamicConsumerContent } from './native-platform-public-state.mjs';
import { componentReceiptEvidence, componentTraceMode, grokTrustTargets, recordComponentTrace, runComponentQualification, runComponentSuites } from './native-platform-public-components.mjs';
import { confirmedSharedRetention, verifyBatchFixtureRemoval, verifyFixtureRemoval } from './native-platform-public-removal.mjs';
import { qualificationGroup } from './native-platform-qualification-group.mjs';
import { executePublicAw } from './native-platform-public-process.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { clients, prepareEnvironment } from './native-platform-runtime.mjs';

// Test Value Gate: when the job pool cannot start a unit, component mode
// must not begin preparing its private client launcher outside that pool.
test('leaves public component client preparation inside its qualification unit', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-client-unit-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const clientBin = path.join(root, 'client-bin');
  const failure = new Error('qualification-unit-unavailable');
  await assert.rejects(qualifyPublicAw({ root, clientBin, platform: 'codex',
    group: { async runUnit() { throw failure; } } }, { components: true }), failure);
  await assert.rejects(fs.stat(clientBin), { code: 'ENOENT' });
});

const publicResponse = (command, data) => ({
  exitCode: 0, terminationReason: 'complete', stderr: '',
  stdout: JSON.stringify({ schemaVersion: 2, command, status: 'success',
    data: /^plugin\.(?:install|sync|status|remove)$/u.test(command) ? { schemaVersion: 3, ...data } : data, diagnostics: [] }),
});

function statusTarget({ pluginId, target, scope, blockerCodes = [], deploymentObservations = [], postAssessment }, summary = 'ready') {
  return { pluginId, target, requirementScope: scope, requirementState: 'required', summary, blockerCodes, dependencies: [],
    satisfaction: summary === 'ready' ? 'satisfied' : 'pending',
    own: postAssessment ?? {
      alignment: { componentGaps: [] },
      deployments: deploymentObservations.map(platformObservation => ({
        ...platformObservation.after, platformObservation, observationStatus: 'observed',
        installedComponents: platformObservation.after.components ?? [],
      })),
    },
  };
}

function statusInventory(targets) {
  return targets.map(target => ({ pluginId: target.pluginId, sourceState: 'ready', blockerCodes: [], targetResults: [target] }));
}

function statusCounts(unit, counts) {
  return { unit, ready: 0, updateAvailable: 0, notInstalled: 0, actionRequired: 0, damaged: 0, blocked: 0,
    unconfirmed: 0, notApplicable: 0, ...counts };
}

function settledStatus(nodes) {
  return { schemaVersion: 3, inSync: true, allSatisfied: true, targetCounts: statusCounts('target', { ready: nodes.length }),
    rootCounts: statusCounts('root', { ready: nodes.length }), inventory: statusInventory(nodes.map(node => statusTarget(node))) };
}

// Each scenario below changes the external command response. Its many isolated
// suites can share the same verified build, just as they do in a hosted group.
async function componentScenarios(t) {
  const group = await qualificationGroup();
  t.after(() => group.finish());
  return async (unit, dependencies) => (await runComponentSuites([unit], dependencies, group))[0];
}

// A process can fail before its first observation or return a timed-out Windows Job result.
test('keeps the public command and actual scope when the process has no snapshots', async (t) => {
  const runScenario = await componentScenarios(t);
  const catalog = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-qualification-source-test-'));
  t.after(() => fs.rm(catalog, { recursive: true, force: true }));
  await fs.writeFile(path.join(catalog, 'catalog-manifest.json'), JSON.stringify({ entries: [] }));
  const helperFailures = { 'helper-failure': {}, 'helper-timeout': { timedOut: true }, 'helper-signal': { signal: 'SIGTERM' },
    'helper-max-buffer': { maxBufferExceeded: true }, 'helper-truncated': { stdoutTruncated: true }, 'helper-wrong-command': {} };
  for (const outcome of ['timeout', 'preflight', 'unclassified', 'signal', 'invalid-output', ...Object.keys(helperFailures)]) {
    const command = ['preflight', 'unclassified'].includes(outcome) ? 'source.add' : 'target.set';
    const privateMessage = 'private_fixture_output_that_must_stay_out_of_the_report';
    const result = await runScenario({ platform: 'generic', scope: 'project', suite: 'candidate', catalog }, {
      executeCommand: async () => ({ exitCode: 0 }),
      async executeAw(launcher, args, options) {
        const called = args.slice(0, 2).join('.');
        if (called !== command) return publicResponse(called, { availability: [{ id: 'generic', installations: [] }] });
        if (outcome === 'preflight') {
          if (process.platform === 'win32') throw new Error(privateMessage);
          return executePublicAw(launcher, args, options, {
            execFile(_command, _args, _options, callback) { callback(new Error(privateMessage), ''); },
          });
        }
        if (outcome === 'unclassified') throw Object.assign(new Error(privateMessage), { publicAwProcessFailure: {
          stage: privateMessage, reason: privateMessage, processCleanup: privateMessage, leaseCleanup: privateMessage,
          raw: privateMessage, resultAvailable: true,
        } });
        if (outcome === 'signal') return { exitCode: null, signal: 'SIGTERM', terminationReason: 'complete', stdout: privateMessage };
        if (Object.hasOwn(helperFailures, outcome)) {
          const receipt = publicResponse(outcome === 'helper-wrong-command' ? 'plugin.status' : called, { raw: privateMessage });
          return { ...receipt, exitCode: 250, descendantCleanupGuaranteed: true, stderr: privateMessage, ...helperFailures[outcome] };
        }
        if (outcome === 'invalid-output') return { exitCode: 1, terminationReason: 'complete', stdout: privateMessage };
        return { exitCode: 124, timedOut: true, cancelled: false, terminationReason: 'timeout', descendantCleanupGuaranteed: true,
          stdout: privateMessage, stderr: privateMessage };
      },
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.commandFailures?.length, 1);
    const [failure] = result.commandFailures;
    assert.equal(failure.command, command);
    if (command === 'target.set') {
      assert.equal(failure.scope, 'user');
    } else assert(!Object.hasOwn(failure, 'scope'));
    if (outcome === 'timeout') {
      assert.equal(failure.timedOut, true);
      assert.equal(failure.terminationReason, 'timeout');
      assert.equal(failure.descendantCleanupGuaranteed, true);
    } else if (['preflight', 'unclassified'].includes(outcome)) {
      assert.equal(failure.stage, 'execute');
      assert.equal(failure.error, 'process-failed');
      assert(!Object.hasOwn(failure, 'exitCode'));
      assert.deepEqual(failure.processFailure, outcome === 'unclassified' || process.platform === 'win32' ? {
        stage: 'unknown', reason: 'unknown', resultAvailable: false, processCleanup: 'unknown', leaseCleanup: 'unknown',
      } : {
        stage: 'inspection-lease-acquire', reason: 'inspection-lease-acquisition-failed',
        resultAvailable: false, processCleanup: 'not-needed', leaseCleanup: 'unconfirmed',
      });
    } else if (outcome === 'signal') {
      assert.equal(failure.exitCode, null);
      assert.equal(failure.signal, 'SIGTERM');
    } else if (Object.hasOwn(helperFailures, outcome)) {
      assert.equal(failure.exitCode, 250);
      assert.equal(failure.stage, 'execute');
      assert(!Object.hasOwn(failure, 'descendantCleanupGuaranteed'));
      assert.deepEqual(failure.awReceipt, outcome === 'helper-failure' ? { status: 'success' } : undefined, outcome);
    } else if (outcome === 'invalid-output') {
      assert.equal(failure.exitCode, 1);
      assert.equal(failure.stage, 'response');
    }
    assert(!JSON.stringify(result).includes(privateMessage));
  }
});

// A plausible payload from another command, or a failed receipt with exit 0,
// must stop the qualification before its next command consumes the result.
test('binds component receipts to the requested command and public status and exit code', async (t) => {
  const runScenario = await componentScenarios(t);
  const catalog = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-component-receipt-test-'));
  t.after(() => fs.rm(catalog, { recursive: true, force: true }));
  await fs.writeFile(path.join(catalog, 'catalog-manifest.json'), JSON.stringify({ entries: ['agent-subagent', 'agent-explore', 'agent-advisor']
    .map(name => ({ name, dependencies: [], version: '1.0.0', artifactDigest: 'fixture-digest' })) }));
  const commands = ['target.set', 'source.add', 'source.sync', 'plugin.install', 'plugin.status'];
  for (const { request, command = request, status, exitCode, diagnostics = [], valid = false } of [
    { request: 'target.set', command: 'plugin.status', status: 'success', exitCode: 0 },
    { request: 'plugin.install', status: 'failed', exitCode: 0 },
    { request: 'plugin.status', status: 'failed', exitCode: 0 },
    { request: 'plugin.install', status: 'partial', exitCode: 1 },
    { request: 'target.set', status: 'success', exitCode: 0, diagnostics: [{ code: 'processCleanupUnconfirmed', severity: 'error' }] },
    { request: 'plugin.install', status: 'partial', exitCode: 4, valid: true },
    { request: 'plugin.install', status: 'partial', exitCode: 1, valid: true,
      diagnostics: [{ code: 'processCleanupUnconfirmed', severity: 'error' }] },
  ]) {
    const calls = [];
    const report = await runScenario({ platform: 'generic', scope: 'project', suite: 'candidate', catalog }, {
      executeCommand: async () => ({ exitCode: 0 }),
      async executeAw(_launcher, args, { env }) {
        const called = args.slice(0, 2).join('.');
        calls.push(called);
        if (called === 'source.sync') await fs.writeFile(path.join(env.AW_HOME, 'catalog-state.json'), JSON.stringify({
          sources: { 'qualification-official': { active: { snapshotDigest: 'fixture-snapshot' } } },
        }));
        const data = called === 'target.set' ? { availability: [{ id: 'generic', installations: [] }] } : { nodeResults: [] };
        const result = publicResponse(called, data);
        if (called !== request) return result;
        return { ...result, exitCode, stdout: JSON.stringify({ schemaVersion: 2, command, status, data, diagnostics }) };
      },
    });
    assert.equal(report.status, 'failed');
    assert.deepEqual(calls, valid ? commands : commands.slice(0, commands.indexOf(request) + 1));
    assert.equal(report.commandFailures.length, 1);
    const [failure] = report.commandFailures;
    assert.equal(failure.command, request);
    assert.equal(failure.exitCode, exitCode);
    assert.equal(failure.stage, valid ? 'command' : 'response');
    assert.equal(failure.awReceipt?.status, valid ? status : undefined);
  }
});

// Test Value Gate: published evidence must keep each independent Catalog failure and omit private command data.
test('records separate, redacted failures from the public component Catalog report', async (t) => {
  const runScenario = await componentScenarios(t);
  const catalog = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-component-catalog-test-'));
  t.after(() => fs.rm(catalog, { recursive: true, force: true }));
  const roleNames = { 'agent-subagent': [], 'agent-explore': [], 'agent-advisor': [] };
  const staticPlugins = ['first-static', 'second-static', 'third-static'];
  const names = [...Object.keys(roleNames), ...staticPlugins];
  await fs.writeFile(path.join(catalog, 'catalog-manifest.json'), JSON.stringify({ entries: names.map(name => ({
    name, source: name, dependencies: [], version: '1.0.0', artifactDigest: 'fixture-digest',
  })) }));
  for (const name of staticPlugins) {
    const folder = path.join(catalog, name, '.agents-plugin');
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, 'plugin.json'), JSON.stringify({ skills: 'skills' }));
  }
  const pluginId = name => `qualification-official/${name}`;
  const sourceSkill = '---\nname: working-skill\ndescription: Working Skill\n---\n# Heading\n\nInstalled authored content\n';
  const subject = { pluginId: pluginId('third-static'), target: 'generic', scope: 'project' };
  const targets = Object.entries(roleNames).map(([name, roles]) => ({ pluginId: pluginId(name), scope: 'project',
    target: 'generic', blockerCodes: [], deploymentReceipts: [], componentGaps: roles.map(role => ({ id: `agent:${role}`,
      kind: 'agent', name: role, providerPluginId: pluginId(name), reasonCode: 'interface-unsupported', requiredFeatures: ['agent'] })) }));
  const privateValues = ['/host/private/profile', 'FAKE_ENVIRONMENT=private', 'secret-marker-value', 'fake-credential', 'raw invocation body', 'unsafeDiagnosticCode'];
  const privateText = privateValues.join(' ');
  const startTime = 'Sat Nov 21 09:01:02 2026';
  const affectedProcess = { pid: 43, ppid: 41, startTime, markerMatches: false };
  const first = { stage: 'observation', reason: 'known-process-marker-missing', rootPid: 41, affectedPids: [43],
    processes: [...Array.from({ length: 40 }, (_, index) => ({ pid: 100 + index })), { ...affectedProcess, command: privateText }] };
  const last = { ...first, stage: 'cleanup', reason: 'process-marker-unreadable' };

  const run = mode => runScenario({ platform: 'generic', scope: 'project', suite: 'candidate', catalog }, {
    executeCommand: async () => ({ exitCode: 0 }),
    async executeAw(_launcher, args, { env, cwd }) {
      const command = args.slice(0, 2).join('.');
      if (command === 'target.set') return publicResponse(command, { availability: [{ id: 'generic', installations: [] }] });
      if (command === 'source.sync') await fs.writeFile(path.join(env.AW_HOME, 'catalog-state.json'), JSON.stringify({
        sources: { 'qualification-official': { active: { snapshotDigest: 'fixture-snapshot' } } },
      }));
      if (command === 'plugin.status') return publicResponse(command, settledStatus(targets));
      if (args[2] === pluginId('agent-subagent')) {
        for (const skill of ['spawn-subagent', 'explore-facts', 'consult-advisor']) {
          const directory = path.join(cwd, '.agents', 'skills', skill);
          await fs.mkdir(directory, { recursive: true });
          await fs.writeFile(path.join(directory, 'SKILL.md'), skill);
        }
      }
      if (args[2] !== pluginId('first-static')) return publicResponse(command, { nodeResults: targets });
      assert.deepEqual(args.slice(2, args.indexOf('--scope')), staticPlugins.map(pluginId));
      if (mode === 'cleanup') {
        throw Object.assign(new Error(privateText), { name: 'ProviderProcessCleanupError', env: { credentials: privateText },
          result: { ...publicResponse(command, {}), exitCode: 1, stdout: JSON.stringify({
            schemaVersion: 2, command, status: 'failed', data: { raw: privateText }, diagnostics: [
              { code: 'processCleanupUnconfirmed', severity: 'error', message: privateText,
                detail: { reasonCode: 'unsafeDiagnosticCode', path: privateText } },
              { code: 'unsafeDiagnosticCode', severity: 'error', message: privateText },
            ], nextActions: [{ argv: [privateText] }],
          }), stderr: privateText, timedOut: false },
          publicAwProcessDiagnostics: [first, { ...first, reason: 'intermediate' }, last],
          publicAwProcessNames: [{ pid: 43, processName: 'grok', startTime, source: 'identity-ps-ucomm', args: [privateText] }],
          publicAwMarkerRows: [{ pid: 43, queryId: 7, commandForm: 'parenthesized', markerMatches: false,
            command: privateText, startupEnvironment: { status: 'complete', environmentBytes: 58, environment: privateText } }],
          qualificationMarkerIdentityConfirmations: { source: 'observer-local-post-marker-identity-query', omitted: 0,
            records: [{ pid: 43, result: 'present', raw: privateText }] },
        });
      }
      if (mode === 'process') {
        throw Object.assign(new Error(privateText), { processTreeDiagnostics: [{ stage: 'cleanup', rootPid: 74,
          reason: 'root-marker-missing', affectedPids: [74], processes: [{ pid: 74, command: privateText }] }] });
      }
      if (mode === 'planning') {
        return { ...publicResponse(command, {}), exitCode: 3, stdout: JSON.stringify({
          schemaVersion: 2, command, status: 'blocked', diagnostics: [
            { code: 'deploymentPreferencesInvalid', severity: 'error', message: privateText },
            { code: 'pluginUnavailable', severity: 'error', subject: { pluginId: pluginId('second-static') }, message: privateText },
          ], data: {},
        }) };
      }
      const installed = path.join(cwd, '.agents', 'skills', 'working-skill');
      await fs.mkdir(installed, { recursive: true });
      await fs.writeFile(path.join(installed, 'SKILL.md'), mode === 'truncated' ? '# Heading\n'
        : mode === 'corrupt' ? sourceSkill.replace('authored', 'altered') : sourceSkill);
      return { ...publicResponse(command, {}), exitCode: 4, stderr: privateText, stdout: JSON.stringify({
        schemaVersion: 2, command, status: 'partial', diagnostics: [
          { code: 'nativeTrustRequired', severity: 'error', subject, message: privateText },
          { code: 'nativeCliFailed', severity: 'error', subject: { ...subject, pluginId: pluginId('second-static'), scope: 'user' } },
          { code: 'platformExecutionFailed', severity: 'error', subject: { ...subject, pluginId: pluginId('second-static'), target: 'pi' } },
        ], data: { nodeResults: [
          { pluginId: pluginId('first-static'), target: 'generic', scope: 'project', execution: 'applied', blockerCodes: [] },
          { pluginId: pluginId('third-static'), target: 'generic', scope: 'project', execution: 'not-run',
            blockerCodes: ['requiredConfigMissing', 'unsafeDiagnosticCode'], componentGaps: [{ raw: privateText }] },
        ] },
      }) };
    },
  });
  const authored = path.join(catalog, 'first-static/generic/skills/working-skill');
  await fs.mkdir(authored, { recursive: true });
  await fs.writeFile(path.join(authored, 'SKILL.md'), sourceSkill);
  const reports = [];
  for (const mode of ['cleanup', 'process', 'planning', 'partial', 'truncated', 'corrupt']) reports.push(await run(mode));
  const [cleanup, later, planning, partial] = reports.map(report => {
    assert.equal(report.status, 'failed');
    assert.equal(report.commandFailures.length, 1);
    const [failure] = report.commandFailures;
    assert.deepEqual(failure.pluginIds, staticPlugins.map(pluginId));
    for (const privateValue of privateValues) assert(!JSON.stringify(report).includes(privateValue));
    return failure;
  });
  for (const report of reports.slice(0, 3)) {
    assert.match(report.reason, /Shipped plugin installation failed: first-static, second-static, third-static/u);
    for (const name of staticPlugins) assert(report.catalog.plugins[name].error);
  }
  assert.deepEqual([cleanup.command, cleanup.stage, cleanup.scope, cleanup.error],
    ['plugin.install', 'execute', 'project', 'ProviderProcessCleanupError']);
  assert.equal(cleanup.exitCode, 1);
  assert.deepEqual(cleanup.awReceipt, { status: 'failed', diagnostics: [{ code: 'processCleanupUnconfirmed', severity: 'error' }] });
  assert.deepEqual(cleanup.processDiagnostics.map(row => row.reason), [first.reason, last.reason]);
  assert.equal(cleanup.processDiagnostics[0].processes.length, 32);
  assert.equal(cleanup.processDiagnostics[0].omittedProcesses, 9);
  assert.deepEqual(cleanup.processDiagnostics[0].processes.find(row => row.pid === 43), affectedProcess);
  assert.equal(cleanup.processNames[0].processName, 'grok');
  assert.equal(cleanup.markerRows[0].startupEnvironment.environmentBytes, 58);
  assert.equal(cleanup.markerIdentityConfirmations.records[0].result, 'present');
  assert.deepEqual([later.command, later.stage, later.processDiagnostics[0].rootPid], ['plugin.install', 'execute', 74]);
  assert.equal(later.awReceipt, undefined);
  assert.equal(planning.awReceipt.status, 'blocked');
  const planningRows = reports[2].catalog.plugins;
  assert.match(planningRows['first-static'].error, /missing or duplicate target .*deploymentPreferencesInvalid/u);
  assert.match(planningRows['second-static'].error, /missing or duplicate target .*pluginUnavailable/u);
  assert.match(planningRows['third-static'].error, /missing or duplicate target .*deploymentPreferencesInvalid/u);
  const partialRows = reports[3].catalog.plugins;
  assert.equal(partialRows['first-static'].skills[0].sha256, createHash('sha256').update(sourceSkill).digest('hex'));
  assert.match(partialRows['second-static'].error, /missing or duplicate target \(partial\)$/u);
  assert.match(partialRows['third-static'].error, /install target incomplete .*requiredConfigMissing.*nativeTrustRequired/u);
  assert.deepEqual(partial.awReceipt.diagnostics, [{ code: 'nativeTrustRequired', severity: 'error', subject }]);
  for (const report of reports.slice(4)) {
    assert.match(report.catalog.plugins['first-static'].error, /installed Skill digest mismatch/iu);
    assert.match(report.catalog.plugins['second-static'].error, /missing or duplicate target \(partial\)$/u);
  }
  assert.deepEqual(partial.awReceipt.targets.map(target => target.pluginId), [pluginId('first-static'), pluginId('third-static')]);
});

// The v2 receipt names the write failure on its provider and the unmet
// dependency on each consumer. Only a diagnostic without a subject applies to the batch.
test('keeps lifecycle blockers on their own candidate plugins after a provider failure', async () => {
  const target = 'generic';
  const scope = 'project';
  const entries = ['provider', 'consumer', 'user-consumer', 'command-consumer', 'collision', 'unreported', 'unplanned'].map(name => ({ name }));
  const subject = name => ({ pluginId: 'team/' + name, target, scope });
  const rows = [
    ['provider', 'failed', 'portableWriteFailed'],
    ['consumer', 'not-run', 'dependencyApplyFailed'],
    ['user-consumer', 'not-run', 'userProviderNotSatisfied'],
    ['command-consumer', 'not-run', 'commandPackageProviderNotSatisfied'],
    ['collision', 'not-run', 'artifactCollision', 'crossScopeSkillCollision'],
  ];
  const nodeResults = rows.map(([name, execution, ...blockerCodes]) => ({ ...subject(name), execution, blockerCodes,
    observation: 'unknown', content: 'unknown', requiredBy: name === 'provider' ? ['team/consumer'] : [] }));
  const diagnostics = rows.flatMap(([name, , ...codes]) => codes.map(code => ({
    code, severity: 'error', subject: subject(name), message: 'private operation output',
    detail: { reasonCode: 'unknownPrivateReason', path: '/private/catalog' },
  })));
  // The real public summary also repeats the provider's write failure without a
  // subject and names the provider on a copy of the consumer's dependency error.
  diagnostics.unshift({ code: 'portableWriteFailed', severity: 'error' },
    { code: 'dependencyApplyFailed', severity: 'error', subject: { pluginId: 'team/provider' } });
  diagnostics.push({ code: 'unknownPrivateCode', severity: 'error' },
    { code: 'portableWriteFailed', severity: 'error', subject: { ...subject('unreported'), sourceId: 'other' } },
    ...Array.from({ length: 8 }, (_, index) => ({ code: 'operationReviewStale', severity: 'error',
      detail: { reasonCode: 'sourceChanged', path: '/private/catalog/' + index } })),
    { code: 'commandPackagePreparationFailed', severity: 'error', subject: subject('unplanned') });
  nodeResults[0].blockerCodes.push('unknownPrivateCode');
  const value = { schemaVersion: 2, command: 'plugin.install', status: 'partial',
    data: { nodeResults, remainingTargets: rows.map(([name]) => subject(name)) }, diagnostics };
  const ctx = { platform: target, scope, root: '/isolated', result: async () => ({ exitCode: 4, value }) };
  const report = { catalog: { plugins: {} } };
  await assert.rejects(qualifyRemainingPlugins(ctx, report, undefined, 'team', entries), /Shipped plugin installation failed/u);
  for (const [name, , ...codes] of rows) {
    assert.equal(report.catalog.plugins[name].error, `team/${name}: install target incomplete (partial, ${codes.join(', ')})`);
  }
  assert.equal(report.catalog.plugins.unreported.error, 'team/unreported: missing or duplicate target (partial, operationReviewStale)');
  assert.equal(report.catalog.plugins.unplanned.error, 'team/unplanned: missing or duplicate target (partial, commandPackagePreparationFailed)');
  const evidence = componentReceiptEvidence(value, { command: value.command, scope, pluginIds: entries.map(({ name }) => subject(name).pluginId) }, target);
  assert.deepEqual(evidence.awReceipt.targets[0].blockerCodes, ['portableWriteFailed']);
  assert.doesNotMatch(JSON.stringify([report, evidence]), /private operation output|unknownPrivate|\/private\/catalog/u);
});

test('keeps fixed native install blockers and does not guess a batch reason for a redacted target', async () => {
  // These fixed codes originate in the native installation precheck and
  // artifact renderer; unknown backend codes can contain private text.
  for (const [platform, code] of [
    ['claude', 'externalOwnershipPresent'],
    ['codex', 'componentSensitiveConfigExposed'],
    ['codex', 'sourceChanged'],
    ['claude', 'legacyStateUnsupported'],
    ['codex', 'catalogSourceConflict'],
    ['codex', 'agentReferenceInvalid'],
  ]) {
    const scope = 'project';
    const entries = ['blocked', 'redacted', 'unplanned-redacted', 'unreported'].map(name => ({ name }));
    const subject = name => ({ pluginId: 'team/' + name, target: platform, scope });
    const privateCode = 'unknownPrivateCode';
    const nodeResults = [
      { ...subject('blocked'), execution: 'not-run', blockerCodes: [code] },
      { ...subject('redacted'), execution: 'failed', blockerCodes: [privateCode] },
    ];
    const diagnostic = (name, diagnosticCode) => ({ code: diagnosticCode, severity: 'error',
      subject: subject(name), message: 'private operation output', detail: { path: '/private/catalog' } });
    const value = { schemaVersion: 2, command: 'plugin.install', status: 'partial',
      data: { nodeResults, remainingTargets: entries.map(({ name }) => subject(name)) },
      diagnostics: [
        diagnostic('blocked', code),
        diagnostic('redacted', privateCode),
        diagnostic('unplanned-redacted', privateCode),
        { code: 'operationReviewStale', severity: 'error' },
      ] };
    const ctx = { platform, scope, root: '/isolated', result: async () => ({ exitCode: 4, value }) };
    const report = { catalog: { plugins: {} } };
    await assert.rejects(qualifyRemainingPlugins(ctx, report, undefined, 'team', entries), /Shipped plugin installation failed/u);
    assert.equal(report.catalog.plugins.blocked.error, `team/blocked: install target incomplete (partial, ${code})`);
    assert.equal(report.catalog.plugins.redacted.error, 'team/redacted: install target incomplete (partial, unrecognized blocker (redacted))');
    assert.equal(report.catalog.plugins['unplanned-redacted'].error, 'team/unplanned-redacted: missing or duplicate target (partial, unrecognized blocker (redacted))');
    assert.equal(report.catalog.plugins.unreported.error, 'team/unreported: missing or duplicate target (partial, operationReviewStale)');
    const evidence = componentReceiptEvidence(value, { command: value.command, scope,
      pluginIds: entries.map(({ name }) => subject(name).pluginId) }, platform);
    assert.deepEqual(evidence.awReceipt.targets.map(row => row.blockerCodes), [[code], []]);
    assert.doesNotMatch(JSON.stringify([report, evidence]), /private operation output|unknownPrivateCode|\/private\/catalog/u);
  }
});

// Test Value Gate: new retirement failures in public v2 receipts must remain
// distinguishable from unknown diagnostics without disclosing private detail.
test('retains fixed retirement receipt codes and redacts unknown diagnostics', () => {
  const scope = 'project', target = 'codex', pluginId = 'team/retired';
  const subject = { pluginId, target, scope };
  const privateCode = 'unknownPrivateCode';
  const diagnostic = code => ({ code, severity: 'error', subject, message: '/private/retirement',
    detail: { reasonCode: privateCode, path: '/private/retirement' } });
  const codes = ['nativeRetireFailed', 'removedPluginNativeOwnershipUnavailable', 'nativeRetirementPostcheckFailed', 'nativeManagedRegistration'];
  const value = { schemaVersion: 2, command: 'plugin.remove', status: 'partial', diagnostics: [...codes, privateCode].map(diagnostic),
    data: { nodeResults: [{ ...subject, execution: 'partial', blockerCodes: [...codes, privateCode],
      deploymentReceipts: [{ diagnostics: [diagnostic(codes[2]), diagnostic(privateCode)] }] }] } };
  const evidence = componentReceiptEvidence(value, { command: value.command, scope, pluginIds: [pluginId] }, target);
  assert.deepEqual(evidence.awReceipt, { status: 'partial',
    diagnostics: codes.map(code => ({ code, severity: 'error', subject })),
    targets: [{ ...subject, execution: 'partial', blockerCodes: codes,
      diagnostics: [{ code: codes[2], severity: 'error', subject }] }] });
  assert.doesNotMatch(JSON.stringify(evidence), /unknownPrivateCode|\/private\/retirement/u);
});

test('distinguishes denied and undecided Pi trust when the project inventory is hidden', async t => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-pi-hidden-'));
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  const file = path.join(project, 'trust.json');
  const original = JSON.stringify({ [project]: true });
  await fs.writeFile(file, original);
  const queries = [];
  await qualifyPublicPlatformCases({ platform: 'pi', scope: 'project', project, env: { PI_CODING_AGENT_DIR: project },
    check: (_, run) => run(), command: async () => ({ stdout: 'No packages installed.' }) }, {
    ready: { summary: 'ready', activation: 'unknown' },
    status: async ({ expected, diagnostic }) => {
      queries.push([JSON.parse(await fs.readFile(file, 'utf8'))[project], expected.summary, expected.registration,
        expected.blockerCodes, diagnostic]);
    },
  });
  assert.deepEqual(queries, [
    [false, 'blocked', 'unknown', ['piProjectTrustDenied'], 'piProjectTrustDenied'],
    [undefined, 'unconfirmed', 'unknown', undefined, 'piProjectRegistrationNotVisible'],
  ]);
  assert.equal(await fs.readFile(file, 'utf8'), original);
});

test('retains Pi trust denial in both blockers and diagnostics', () => {
  const subject = { target: 'pi', scope: 'project', pluginId: 'team/roles' };
  const code = 'piProjectTrustDenied';
  const value = { schemaVersion: 2, command: 'plugin.install', status: 'blocked', diagnostics: [{ code, severity: 'error', subject }],
    data: { nodeResults: [{ ...subject, execution: 'not-run', blockerCodes: [code] }] } };
  const { awReceipt } = componentReceiptEvidence(value, { command: value.command, scope: subject.scope, pluginIds: [subject.pluginId] }, subject.target);
  assert.deepEqual(awReceipt.targets[0].blockerCodes, [code]);
  assert.deepEqual(awReceipt.diagnostics, value.diagnostics);
});

test('retains only the public host configuration code and reason', () => {
  const subject = { target: 'codex', scope: 'project' };
  const value = { schemaVersion: 2, command: 'plugin.sync', status: 'blocked',
    diagnostics: [{ code: 'hostConfigInvalid', severity: 'error', subject,
      detail: { reasonCode: 'hostConfigSyntaxInvalid', path: '/private/project' } }] };
  const { awReceipt } = componentReceiptEvidence(value, { command: value.command, scope: 'project', pluginIds: ['team/demo'] }, 'codex');
  assert.deepEqual(awReceipt.diagnostics, [{ code: 'hostConfigInvalid', severity: 'error', subject, reasonCode: 'hostConfigSyntaxInvalid' }]);
});

test('retains the fixed Pi configuration notice when another component failed', () => {
  const target = 'pi', scope = 'project', pluginId = 'team/roles';
  const subject = { target, scope, pluginId };
  const value = { schemaVersion: 2, command: 'plugin.install', status: 'partial',
    diagnostics: [{ code: 'piAgentConsumerUnavailable', severity: 'warning', subject, message: '/private/pi',
      detail: { reasonCode: 'piConfigurationUnconfirmed', path: '/private/pi' } }] };
  assert.deepEqual(componentReceiptEvidence(value, { command: value.command, scope, pluginIds: [pluginId] }, target),
    { awReceipt: { status: 'partial', diagnostics: [
      { code: 'piAgentConsumerUnavailable', severity: 'warning', subject, reasonCode: 'piConfigurationUnconfirmed' },
    ] } });
});

test('keeps fixed install and sync blockers when planning produces no targets', async () => {
  const platform = 'generic';
  const scope = 'project';
  const entries = ['first', 'second'].map(name => ({ name }));
  const pluginIds = entries.map(({ name }) => 'team/' + name);
  for (const [command, code] of [
    ['plugin.install', 'projectConfigIgnored'],
    ['plugin.sync', 'syncPluginNotDesired'],
  ]) {
    const diagnostic = { code, severity: 'error' };
    const value = { schemaVersion: 2, command, status: 'blocked', data: { nodeResults: [] },
      diagnostics: [{ ...diagnostic, message: 'private operation output', detail: { path: '/private/catalog' } }] };
    const evidence = componentReceiptEvidence(value, { command, scope, pluginIds }, platform);
    assert.deepEqual(evidence.awReceipt, { status: 'blocked', diagnostics: [diagnostic] });
    if (command === 'plugin.install') {
      const ctx = { platform, scope, root: '/isolated', result: async () => ({ exitCode: 3, value }) };
      const report = { catalog: { plugins: {} } };
      await assert.rejects(qualifyRemainingPlugins(ctx, report, undefined, 'team', entries), /Shipped plugin installation failed/u);
      for (const { name } of entries) {
        assert.equal(report.catalog.plugins[name].error, `team/${name}: missing or duplicate target (blocked, ${code})`);
      }
    }
  }
});

// The failed installation must own its bounded native command evidence even
// when a later status read succeeds or trace output is unavailable.
test('scopes the Codex candidate native trace to the failing Project install', async (t) => {
  const runScenario = await componentScenarios(t);
  const catalog = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-component-codex-test-'));
  t.after(() => fs.rm(catalog, { recursive: true, force: true }));
  const pluginIds = ['agent-subagent', 'agent-explore', 'agent-advisor'].map(name => `qualification-official/${name}`);
  await fs.writeFile(path.join(catalog, 'catalog-manifest.json'), JSON.stringify({ entries: pluginIds.map(id => ({
    name: id.split('/')[1], dependencies: [], version: '1.0.0', artifactDigest: 'fixture-digest',
  })) }));
  const sentinel = 'private_candidate_payload';
  const outcome = { category: 'windows-system-powershell', elapsedMs: 29998, threw: true,
    exitCode: 124, timedOut: true, cleanupUnconfirmed: true, reason: 'timeout', errorCode: 'nativeCliTimedOut' };
  const staleMessage = 'operationPlanStale: deployment evidence changed after the ordinary observation.';
  for (const traced of [true, false]) {
    let traceFile;
    let statusCalls = 0;
    const report = await runScenario({ platform: 'codex', scope: 'project', suite: 'candidate', catalog,
      clientPath: process.env.PATH, traceEntry: process.execPath }, {
      executeCommand: async () => ({ exitCode: 0 }),
      async executeAw(_launcher, args, { env }) {
        const command = args.slice(0, args[1] === 'config' ? 3 : 2).join('.');
        if (command !== 'plugin.install') {
          assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_FILE, undefined);
          assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_MODE, undefined);
        }
        if (command === 'target.set') return publicResponse(command, { availability: [{ id: 'codex', installations: [] }] });
        if (command === 'source.sync') await fs.writeFile(path.join(env.AW_HOME, 'catalog-state.json'), JSON.stringify({
          sources: { 'qualification-official': { active: { snapshotDigest: 'fixture-snapshot' } } },
        }));
        if (command === 'plugin.status') statusCalls++;
        if (command !== 'plugin.install') return publicResponse(command, {});
        assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_MODE, 'codex-component-install');
        assert.deepEqual(JSON.parse(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_ENTRIES), [process.execPath]);
        traceFile = env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_FILE;
        if (traced) await fs.writeFile(traceFile, [
          { phase: 'installation', state: 'installed' }, { phase: 'finish', ...outcome, argv: [sentinel], stdout: sentinel,
            stderr: sentinel, command: sentinel, env: { SECRET: sentinel }, causeCode: sentinel },
          { phase: 'finish', category: sentinel },
        ].map(row => JSON.stringify(row)).join('\n') + '\n');
        return { ...publicResponse(command, {}), exitCode: 3, stderr: sentinel, stdout: JSON.stringify({
          schemaVersion: 2, command, status: 'blocked', diagnostics: [{ code: 'operationPlanStale', message: sentinel }],
          data: { nodeResults: [
            { pluginId: pluginIds[0], target: 'codex', scope: 'user', execution: 'failed', blockerCodes: ['processCleanupUnconfirmed'],
              deploymentReceipts: [{ diagnostics: [{ code: 'processCleanupUnconfirmed', severity: 'error', message: sentinel }] }] },
            { pluginId: pluginIds[0], target: 'codex', scope: 'project', execution: 'not-run',
              blockerCodes: ['operationPlanStale'], componentGaps: [{ stdout: sentinel }], deploymentReceipts: [{
                diagnostics: [{ code: 'operationPlanStale', severity: 'error', message: staleMessage, detail: { path: sentinel } }],
              }] },
          ] },
        }) };
      },
    });
    assert.equal(report.status, 'failed');
    assert.equal(statusCalls, 1);
    assert.match(report.reason, /Shipped role plugin installation failed/u);
    assert.equal(report.commandFailures.length, 1);
    const [failure] = report.commandFailures;
    assert.deepEqual(failure.pluginIds, pluginIds);
    assert.deepEqual(failure.awReceipt.targets.map(({ scope }) => scope), ['project']);
    assert.deepEqual(failure.awReceipt.targets[0].diagnostics, [{ code: 'operationPlanStale', severity: 'error', reason: staleMessage }]);
    assert.deepEqual(failure.nativeCommandTrace, traced ? { state: 'captured', installation: 'installed', records: [outcome] }
      : { state: 'not-created', records: [] });
    assert(!JSON.stringify(report).includes(sentinel));
    await assert.rejects(fs.stat(traceFile), { code: 'ENOENT' });
  }
});

// A scope edits its own catalog; platform and pair fixtures must never gain
// another variant's plugins or inherit another scope's changes.
test('copies the correct component fixture into every independent scope', async () => {
  const native = ['hook-only', 'mixed-components', 'single-agent', 'single-hook', 'single-instruction', 'single-mcp', 'single-skill'];
  const cases = [
    ['codex', 'user', 'matrix', native], ['pi', 'project', 'matrix', native],
    ['generic', 'project', 'matrix', [...native, 'without-skills']],
    ['pi', 'user', 'pi-pair', ['single-agent', 'single-instruction']],
    ['grok', 'project', 'grok-hook-pair', ['single-agent', 'single-hook']],
    ['grok', 'project', 'grok-rule-pair', ['single-agent', 'single-instruction']],
    ['grok', 'project', 'grok-user-hook-pair', ['single-agent', 'single-hook']],
  ];
  const inputs = cases.map(([platform, scope, suite]) => ({ platform, scope, suite, clientPath: process.env.PATH }));
  const builtByHome = new Map();
  const catalogs = new Map();
  const outcomes = await runComponentSuites(inputs, {
    executeCommand: async () => ({ exitCode: 0 }),
    async executeAw(_launcher, args, { cwd, env }) {
      const command = args.slice(0, args[0] === 'dev' ? 3 : 2).join('.');
      if (command === 'target.set') return publicResponse(command, { availability: [{ id: args[2], installations: [] }] });
      if (command === 'dev.plugin.create') {
        const folder = path.join(cwd, 'plugins', args[3], '.agents-plugin');
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(path.join(folder, 'plugin.json'), '{}');
      }
      if (command === 'dev.catalog.build') {
        const plugins = (await fs.readdir(path.join(cwd, 'plugins'))).sort();
        builtByHome.set(env.AW_HOME, plugins);
        const directory = path.join(cwd, '.aw', 'catalog');
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'plugins.json'), JSON.stringify(plugins));
      }
      if (command === 'source.add') {
        const directory = args[args.indexOf('--path') + 1];
        const plugins = JSON.parse(await fs.readFile(path.join(directory, 'plugins.json')));
        await fs.writeFile(path.join(directory, 'scope-owned'), '', { flag: 'wx' });
        catalogs.set(env.AW_HOME, { plugins, directory });
        return { ...publicResponse(command, {}), exitCode: 3, stdout: JSON.stringify({
          schemaVersion: 2, command, status: 'blocked', diagnostics: [], data: {},
        }) };
      }
      return publicResponse(command, {});
    },
  });
  assert.equal(builtByHome.size, 6);
  assert.equal(catalogs.size, cases.length);
  for (const authorHome of builtByHome.keys()) assert(!catalogs.has(authorHome));
  const expected = cases.map(([, , , plugins]) => plugins.join('/')).sort();
  assert.deepEqual([...catalogs.values()].map(({ plugins }) => plugins.join('/')).sort(), expected);
  assert.deepEqual(outcomes.map(({ platform, scope, suite }) => [platform, scope, suite]), cases.map(row => row.slice(0, 3)));
  assert(outcomes.every(row => row.status === 'failed' && row.commandFailures.at(-1).command === 'source.add'));
  assert(outcomes.every(row => Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0));
  assert.equal(new Set(outcomes.map(row => row.candidateSha256)).size, 1);
  for (const { directory } of catalogs.values()) await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
});

// The authoring tests stop before applying/removing the new revision. Supply
// the unrelated generic install/status observations up to that boundary.
function genericMatrixCommands() {
  const kinds = ['skill', 'agent', 'mcp', 'hook', 'instruction'];
  const installed = new Map();
  return async (command, args, { env, cwd }) => {
    if (command === 'target.set') return publicResponse(command, { availability: [{ id: args[2], installations: [] }] });
    if (!installed.has(env.AW_HOME)) installed.set(env.AW_HOME, new Map());
    const targets = installed.get(env.AW_HOME);
    if (command === 'plugin.install') {
      const scopeIndex = args.indexOf('--scope');
      const scope = args[scopeIndex + 1];
      const pluginIds = args.slice(2, scopeIndex);
      const batchTargets = [];
      for (const pluginId of pluginIds) {
        const name = pluginId.split('/')[1];
        const components = name === 'mixed-components' ? kinds : name === 'without-skills' ? kinds.slice(1)
          : [name === 'hook-only' ? 'hook' : name.replace('single-', '')];
        const hasSkill = components.includes('skill');
        if (hasSkill) {
          const skill = name + '-skill';
          const directory = path.join(scope === 'user' ? env.HOME : cwd, '.agents/skills', skill);
          await fs.mkdir(directory, { recursive: true });
          await fs.writeFile(path.join(directory, 'SKILL.md'), 'qualification-skill-revision-1' + (name === 'mixed-components' ? ' portable edition' : ''));
          await fs.writeFile(path.join(directory, '.agent-workflows-owner.json'), JSON.stringify({ pluginId, skill, owner: 'agent-workflows', scope }));
        }
        const componentGaps = components.filter(kind => kind !== 'skill').map(kind => ({ kind, providerPluginId: pluginId,
          id: kind + ':sample-' + kind, reasonCode: 'interface-unsupported', requiredFeatures: [kind] }));
        const target = { pluginId, target: 'generic', scope, blockerCodes: [], deploymentReceipts: [], componentGaps,
          postAssessment: { alignment: { capabilityOnlyEmpty: !hasSkill, componentGaps }, deployments: [] } };
        targets.set(pluginId, target);
        batchTargets.push(target);
      }
      return publicResponse(command, { nodeResults: batchTargets, remainingTargets: [] });
    }
    if (command === 'plugin.status') return publicResponse(command,
      settledStatus([...targets.values()]));
    if (command === 'plugin.sync') return publicResponse(command, { remainingTargets: [], changes: { outputs: 'none' } });
    assert.equal(command, 'source.add');
    return publicResponse(command, {});
  };
}

// A suite that published the first revision can finish before another suite
// publishes the update. Both builds must use real AW, independent of that suite.
test('builds a shared matrix update after the first suite has been cleaned', async t => {
  const group = await qualificationGroup();
  t.after(() => group.finish());
  const first = { platform: 'generic', scope: 'user' };
  const second = { platform: 'generic', scope: 'project' };
  const prefix = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-matrix-client-'));
  t.after(() => fs.rm(prefix, { recursive: true, force: true }));
  if (process.platform === 'win32') {
    // Windows callers supply an acquired prefix that may be removed on completion.
    first.clientPath = [prefix, process.env.PATH ?? process.env.Path].join(path.delimiter);
  }
  let firstRoot;
  let revision;
  let builds = 0;
  const successfulBuilds = [];
  const authorHomes = new Set();
  const stopped = command => ({ ...publicResponse(command, {}), exitCode: 3,
    stdout: JSON.stringify({ schemaVersion: 2, command, status: 'blocked', diagnostics: [], data: {} }) });
  const scopeCommands = genericMatrixCommands();
  const dependencies = {
    executeCommand: async () => ({ exitCode: 0 }),
    async executeAw(launcher, args, options) {
      const { env, cwd } = options;
      const command = args.slice(0, args[0] === 'dev' ? 3 : 2).join('.');
      if (command === 'target.set' && !firstRoot) firstRoot = path.dirname(env.HOME);
      if (command === 'dev.catalog.build') {
        builds++;
        authorHomes.add(env.AW_HOME);
        if (builds === 2) {
          await assert.rejects(fs.stat(firstRoot), { code: 'ENOENT' });
          assert(!env.PATH.split(path.delimiter).some(entry => entry.startsWith(firstRoot) || entry === prefix));
          const { stdout } = await promisify(execFile)('node', ['-p', 'process.execPath'], { cwd, env });
          assert.equal(await fs.realpath(stdout.trim()), await fs.realpath(process.execPath));
        }
      }
      if (command === 'source.add' && path.dirname(env.HOME) === firstRoot) return stopped(command);
      if (command === 'source.sync') {
        const manifest = JSON.parse(await fs.readFile(path.join(path.dirname(env.HOME), 'catalog/catalog-manifest.json'), 'utf8'));
        revision = manifest.entries.find(entry => entry.name === 'mixed-components')?.version;
        return stopped(command);
      }
      if (!command.startsWith('dev.')) return scopeCommands(command, args, options);
      const result = await executePublicAw(launcher, args, options);
      if (command === 'dev.catalog.build' && result.exitCode === 0) successfulBuilds.push(builds);
      return result;
    },
  };
  const [initial] = await runComponentSuites([first], dependencies, group);
  assert.equal(initial.commandFailures?.at(-1)?.command, 'source.add', initial.reason);
  await assert.rejects(fs.stat(firstRoot), { code: 'ENOENT' });
  await fs.rm(prefix, { recursive: true, force: true });
  const [later] = await runComponentSuites([second], dependencies, group);
  assert.equal(later.commandFailures?.at(-1)?.command, 'source.sync', later.reason);
  assert.deepEqual(successfulBuilds, [1, 2]);
  assert.equal(revision, '0.1.2');
  assert.equal(authorHomes.size, 1);
  assert.equal(initial.candidateSha256, later.candidateSha256);
});

// A failed shared build is an authoring failure for every consumer of that
// variant, not just the first suite that happens to start the work.
test('attributes a failed shared matrix build to every waiting suite without publishing raw data', async () => {
  const secret = 'private_authoring_failure';
  const shared = [
    { platform: 'codex', scope: 'user' }, { platform: 'pi', scope: 'project' }, { platform: 'codex', scope: 'project' },
  ];
  const independent = { platform: 'generic', scope: 'project' };
  let failedBuilds = 0;
  let independentCopies = 0;
  const outcomes = await runComponentSuites([...shared, independent].map(unit => ({ ...unit, clientPath: process.env.PATH })), {
    executeCommand: async () => ({ exitCode: 0 }),
    async executeAw(_launcher, args, { cwd }) {
      const command = args.slice(0, args[0] === 'dev' ? 3 : 2).join('.');
      if (command === 'target.set') return publicResponse(command, { availability: [{ id: args[2], installations: [] }] });
      if (command === 'dev.plugin.create') {
        const directory = path.join(cwd, 'plugins', args[3], '.agents-plugin');
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'plugin.json'), '{}');
      }
      if (command === 'dev.catalog.build') {
        const plugins = await fs.readdir(path.join(cwd, 'plugins'));
        if (!plugins.includes('without-skills')) {
          failedBuilds++;
          return { ...publicResponse(command, {}), exitCode: 1, stderr: secret,
            stdout: JSON.stringify({ schemaVersion: 2, command, status: 'failed', data: { private: secret },
              diagnostics: [{ code: 'processCleanupUnconfirmed', severity: 'error', message: secret }, { code: secret }] }) };
        }
        await fs.mkdir(path.join(cwd, '.aw/catalog'), { recursive: true });
        await fs.writeFile(path.join(cwd, '.aw/catalog/success'), 'independent template');
      }
      if (command === 'source.add') {
        const catalog = args[args.indexOf('--path') + 1];
        assert.equal(await fs.readFile(path.join(catalog, 'success'), 'utf8'), 'independent template');
        independentCopies++;
        return { ...publicResponse(command, {}), exitCode: 3,
          stdout: JSON.stringify({ schemaVersion: 2, command, status: 'blocked', diagnostics: [], data: {} }) };
      }
      return publicResponse(command, {});
    },
  });
  assert.equal(failedBuilds, 1);
  assert.equal(independentCopies, 1);
  const reports = outcomes.slice(0, shared.length);
  for (const report of reports) {
    assert.equal(report.status, 'failed');
    assert.deepEqual(report.commandFailures, [{ command: 'dev.catalog.build', stage: 'command', error: 'public-aw-failed',
      exitCode: 1, terminationReason: 'complete', awReceipt: { status: 'failed',
        diagnostics: [{ code: 'processCleanupUnconfirmed', severity: 'error' }] } }]);
    assert.equal(report.reason, 'dev.catalog.build failed (exit 1)');
  }
  assert.equal(outcomes.at(-1).commandFailures.at(-1).command, 'source.add');
  assert(!JSON.stringify(outcomes).includes(secret));
});

// A failed revision-2 build is shared independently of revision 1. A process
// failure with a receipt must retain the same filtered evidence in each report.
test('attributes a failed shared matrix update to every waiting suite', async () => {
  const secret = 'private_authoring_update';
  const scopeCommands = genericMatrixCommands();
  let initialBuilds = 0;
  let updateBuilds = 0;
  const copies = [];
  const outcomes = await runComponentSuites(['user', 'project'].map(scope => ({ platform: 'generic', scope })), {
    executeCommand: async () => ({ exitCode: 0 }),
    async executeAw(_launcher, args, options) {
      const command = args.slice(0, args[0] === 'dev' ? 3 : 2).join('.');
      const { cwd } = options;
      if (command === 'dev.plugin.create') {
        const directory = path.join(cwd, 'plugins', args[3], '.agents-plugin');
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'plugin.json'), '{}');
      }
      if (command === 'dev.catalog.build') {
        const manifest = JSON.parse(await fs.readFile(path.join(cwd, 'plugins/mixed-components/.agents-plugin/plugin.json'), 'utf8'));
        if (manifest.version === '0.1.2') {
          updateBuilds++;
          throw Object.assign(new Error(secret), { result: { exitCode: 250, terminationReason: 'complete', stderr: secret,
            stdout: JSON.stringify({ schemaVersion: 2, command, status: 'failed', data: { raw: secret },
              diagnostics: [{ code: 'processCleanupUnconfirmed', message: secret }] }) } });
        }
        initialBuilds++;
        await fs.mkdir(path.join(cwd, '.aw/catalog'), { recursive: true });
        await fs.writeFile(path.join(cwd, '.aw/catalog/revision'), manifest.version);
      }
      if (command === 'source.add') {
        const catalog = args[args.indexOf('--path') + 1];
        assert.equal(await fs.readFile(path.join(catalog, 'revision'), 'utf8'), '0.1.1');
        copies.push(catalog);
      }
      if (command.startsWith('dev.')) return publicResponse(command, {});
      return scopeCommands(command, args, options);
    },
  });
  assert.equal(initialBuilds, 1);
  assert.equal(updateBuilds, 1);
  assert.equal(new Set(copies).size, 2);
  for (const report of outcomes) {
    assert.equal(report.status, 'failed');
    assert.equal(report.reason, 'dev.catalog.build execute failed (process-failed)');
    assert.deepEqual(report.commandFailures, [{ command: 'dev.catalog.build', stage: 'execute', error: 'process-failed',
      exitCode: 250, terminationReason: 'complete', awReceipt: { status: 'failed', diagnostics: [{ code: 'processCleanupUnconfirmed' }] } }]);
  }
  assert(!JSON.stringify(outcomes).includes(secret));
  for (const catalog of copies) await assert.rejects(fs.stat(catalog), { code: 'ENOENT' });
});

async function mockMatrixDevCommand(command, args, cwd) {
  if (command === 'dev.catalog.build') await fs.mkdir(path.join(cwd, '.aw/catalog'), { recursive: true });
  if (command === 'dev.plugin.create') {
    const folder = path.join(cwd, 'plugins', args[3] ?? 'single-skill', '.agents-plugin');
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, 'plugin.json'), '{}');
  }
}

// Adjacent independent installs must keep separate native evidence, including
// when AW returns partial on a batch and a subsequent install fails outside AW.
test('keeps Windows Codex Project matrix traces attached to the right installs', async t => {
  const runScenario = await componentScenarios(t);
  const sentinel = 'private_matrix_payload';
  const expectedBatchIds = ['matrix/single-skill', 'matrix/single-agent', 'matrix/single-mcp', 'matrix/single-hook',
    'matrix/single-instruction', 'matrix/mixed-components', 'matrix/hook-only'];
  const matrixSpecs = [
    { name: 'single-skill', kinds: ['skill'] },
    { name: 'single-agent', kinds: ['agent'] },
    { name: 'single-mcp', kinds: ['mcp'] },
    { name: 'single-hook', kinds: ['hook'] },
    { name: 'single-instruction', kinds: ['instruction'] },
    { name: 'mixed-components', kinds: ['skill', 'agent', 'mcp', 'hook', 'instruction'] },
    { name: 'hook-only', kinds: ['hook'] },
  ];
  const specFilePath = (cwd, pkg, spec, kind) => {
    if (kind === 'agent') return path.join(cwd, '.codex', 'agents', `aw-matrix-${spec.name}-sample-agent.toml`);
    if (kind === 'skill') return path.join(pkg, 'skills', `${spec.name}-skill`, 'SKILL.md');
    if (kind === 'mcp') return path.join(pkg, '.mcp.json');
    if (kind === 'hook') return path.join(pkg, 'hooks', 'hooks.json');
    return path.join(pkg, 'scripts', 'aw-instructions.mjs');
  };
  const writeMockCodexFiles = async (cwd, specsToWrite, revision) => {
    for (const spec of specsToWrite) {
      const pkg = path.join(cwd, 'fixture-packages', spec.name);
      await fs.mkdir(pkg, { recursive: true });
      for (const kind of spec.kinds) {
        const file = specFilePath(cwd, pkg, spec, kind);
        await fs.mkdir(path.dirname(file), { recursive: true });
        const suffix = kind === 'skill' && spec.name === 'mixed-components' ? ' native edition' : '';
        await fs.writeFile(file, `qualification-${kind}-revision-${revision}${suffix}\n`);
      }
    }
  };
  const mockTarget = (cwd, spec) => {
    const pkg = path.join(cwd, 'fixture-packages', spec.name);
    const state = { package: 'present', ownership: 'aw',
      components: spec.kinds.map(kind => ({ id: `${kind}:${kind === 'skill' ? `${spec.name}-skill` : `sample-${kind}`}`, presence: 'present' })),
      nativeIdentity: { packageId: spec.name, sourceLocation: pkg } };
    return { pluginId: `matrix/${spec.name}`, target: 'codex', scope: 'project', execution: 'applied',
      observation: 'verified', content: 'satisfied', blockerCodes: [],
      deploymentObservations: [{ after: state }], deploymentReceipts: [{ after: state }] };
  };
  const partialValue = (pluginId) => ({
    schemaVersion: 2, command: 'plugin.install', status: 'partial', diagnostics: [
      { code: 'operationPlanStale', message: sentinel, detail: { reasonCode: sentinel } },
      { code: 'platformExecutionFailed', detail: { reasonCode: 'deploymentPathsChanged' } }, { code: sentinel },
    ], data: { nodeResults: [{ pluginId, target: 'codex', scope: 'project', execution: 'not-run',
      blockerCodes: ['operationPlanStale', sentinel], deploymentReceipts: [{ diagnostics: [{
        code: 'operationPlanStale', severity: 'error', message: sentinel,
        detail: { reasonCode: 'deploymentObservationChanged', path: sentinel } }] }],
    }] },
  });

  // 1. Batched install with remainingTargets attributes incomplete count per MCP cell.
  const remainingTraceFiles = [];
  const remainingReport = await runScenario({ platform: 'codex', scope: 'project', suite: 'matrix',
    clientPath: process.env.PATH, traceEntry: process.execPath }, {
    executeCommand: async () => ({ exitCode: 0 }),
    async executeAw(_launcher, args, { env, cwd }) {
      const command = args.slice(0, args[0] === 'dev' ? 3 : 2).join('.');
      if (command !== 'plugin.install') assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_FILE, undefined);
      if (command === 'target.set') return publicResponse(command, { availability: [{ id: 'codex', installations: [] }] });
      await mockMatrixDevCommand(command, args, cwd);
      if (command !== 'plugin.install') return publicResponse(command, {});
      assert.deepEqual(args.slice(2, args.indexOf('--scope')), expectedBatchIds);
      assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_MODE, 'codex-component-install');
      const traceFile = env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_FILE;
      remainingTraceFiles.push(traceFile);
      await assert.rejects(fs.stat(traceFile), { code: 'ENOENT' });
      await fs.writeFile(traceFile, JSON.stringify({ phase: 'finish', category: 'codex-version', elapsedMs: 1,
        exitCode: 0, threw: false, argv: [sentinel], stdout: sentinel, stderr: sentinel, env: { SECRET: sentinel } }) + '\n', { flag: 'wx' });
      return publicResponse(command, { remainingTargets: [
        { pluginId: 'matrix/single-mcp', target: 'codex', scope: 'user', extra: sentinel },
        { pluginId: 'unrelated/plugin', target: 'claude', scope: 'project', extra: sentinel },
      ] });
    },
  });
  assert.equal(remainingTraceFiles.length, 1);
  assert.equal(remainingReport.status, 'failed');
  const incomplete = { id: 'matrix/single-mcp', exitCode: 0, status: 'success', remainingTargetCount: 2 };
  assert.deepEqual(remainingReport.installFailures.find(row => row.id === incomplete.id), incomplete);
  assert.deepEqual(remainingReport.cells.find(row => row.kind === 'mcp').failure, incomplete);
  assert(!JSON.stringify(remainingReport).includes(sentinel));
  await assert.rejects(fs.stat(remainingTraceFiles[0]), { code: 'ENOENT' });

  // 2. Partial batch exit 4 filters AW receipt diagnostics/targets and captures bounded trace.
  const partialTraceFiles = [];
  const partialReport = await runScenario({ platform: 'codex', scope: 'project', suite: 'matrix',
    clientPath: process.env.PATH, traceEntry: process.execPath }, {
    executeCommand: async () => ({ exitCode: 0 }),
    async executeAw(_launcher, args, { env, cwd }) {
      const command = args.slice(0, args[0] === 'dev' ? 3 : 2).join('.');
      if (command !== 'plugin.install') assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_FILE, undefined);
      if (command === 'target.set') return publicResponse(command, { availability: [{ id: 'codex', installations: [] }] });
      await mockMatrixDevCommand(command, args, cwd);
      if (command !== 'plugin.install') return publicResponse(command, {});
      assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_MODE, 'codex-component-install');
      const traceFile = env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_FILE;
      partialTraceFiles.push(traceFile);
      await assert.rejects(fs.stat(traceFile), { code: 'ENOENT' });
      await fs.writeFile(traceFile, JSON.stringify({ phase: 'finish', category: 'codex-version', elapsedMs: 1,
        exitCode: 0, threw: false, argv: [sentinel], stdout: sentinel, stderr: sentinel, env: { SECRET: sentinel } }) + '\n', { flag: 'wx' });
      return { ...publicResponse(command, {}), exitCode: 4, stdout: JSON.stringify(partialValue('matrix/single-agent')) };
    },
  });
  assert.equal(partialTraceFiles.length, 1);
  assert.equal(partialReport.status, 'failed');
  assert.deepEqual(partialReport.commandFailures[0].pluginIds, expectedBatchIds);
  assert.equal(partialReport.commandFailures[0].stage, 'command');
  assert.equal(partialReport.commandFailures[0].exitCode, 4);
  assert.equal(partialReport.commandFailures[0].nativeCommandTrace.records[0].elapsedMs, 1);
  assert.deepEqual(partialReport.commandFailures[0].awReceipt, { status: 'partial',
    diagnostics: [{ code: 'operationPlanStale' }, { code: 'platformExecutionFailed' }],
    targets: [{ pluginId: 'matrix/single-agent', target: 'codex', scope: 'project', execution: 'not-run', blockerCodes: ['operationPlanStale'],
      diagnostics: [{ code: 'operationPlanStale', severity: 'error', reasonCode: 'deploymentObservationChanged' }] }] });
  assert(!JSON.stringify(partialReport).includes(sentinel));
  await assert.rejects(fs.stat(partialTraceFiles[0]), { code: 'ENOENT' });

  // 3. Adjacent batch install + mixed-components reinstall keep separate trace files without cross-contamination.
  const adjacentTraceFiles = [];
  const adjacentInstalls = [];
  const remainingRoots = new Set(expectedBatchIds);
  let revision = 1;
  const adjacentReport = await runScenario({ platform: 'codex', scope: 'project', suite: 'matrix',
    clientPath: process.env.PATH, traceEntry: process.execPath }, {
    executeCommand: async () => ({ exitCode: 0 }),
    async executeAw(_launcher, args, { env, cwd }) {
      const command = args.slice(0, args[0] === 'dev' ? 3 : 2).join('.');
      if (command !== 'plugin.install') assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_FILE, undefined);
      if (command === 'target.set') return publicResponse(command, { availability: [{ id: 'codex', installations: [] }] });
      await mockMatrixDevCommand(command, args, cwd);
      if (command === 'source.sync') {
        revision = 2;
        await writeMockCodexFiles(cwd, [matrixSpecs.find(spec => spec.name === 'mixed-components')], 2);
        return publicResponse(command, {});
      }
      if (command === 'plugin.status') {
        return publicResponse(command, settledStatus(matrixSpecs.map(spec => mockTarget(cwd, spec))));
      }
      if (command === 'plugin.sync') {
        return publicResponse(command, { remainingTargets: [], changes: { outputs: 'none' },
          nodeResults: matrixSpecs.map(spec => mockTarget(cwd, spec)) });
      }
      if (command === 'plugin.remove') {
        const removeIds = args.slice(2, args.indexOf('--scope'));
        for (const id of removeIds) {
          remainingRoots.delete(id);
          const spec = matrixSpecs.find(item => `matrix/${item.name}` === id);
          if (spec.kinds.includes('agent')) await fs.rm(specFilePath(cwd, '', spec, 'agent'), { force: true });
          await fs.rm(path.join(cwd, 'fixture-packages', spec.name), { recursive: true, force: true });
        }
        return publicResponse(command, {
          requirements: { roots: [...remainingRoots] }, remainingTargets: [],
          nodeResults: removeIds.map(pluginId => ({ pluginId, target: 'codex', scope: 'project', execution: 'applied',
            blockerCodes: [], deploymentPlans: [], deploymentReceipts: [{ after: { package: 'absent', registration: 'absent', ownership: 'none' } }] })),
        });
      }
      if (command !== 'plugin.install') return publicResponse(command, {});
      const pluginIds = args.slice(2, args.indexOf('--scope'));
      adjacentInstalls.push(pluginIds);
      assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_MODE, 'codex-component-install');
      const traceFile = env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_FILE;
      adjacentTraceFiles.push(traceFile);
      await assert.rejects(fs.stat(traceFile), { code: 'ENOENT' });
      await fs.writeFile(traceFile, JSON.stringify({ phase: 'finish', category: 'codex-version', elapsedMs: adjacentInstalls.length,
        exitCode: 0, threw: false, argv: [sentinel], stdout: sentinel, stderr: sentinel, env: { SECRET: sentinel } }) + '\n', { flag: 'wx' });
      if (adjacentInstalls.length === 1) {
        assert.deepEqual(pluginIds, expectedBatchIds);
        await writeMockCodexFiles(cwd, matrixSpecs, 1);
        return publicResponse(command, { remainingTargets: [], nodeResults: matrixSpecs.map(spec => mockTarget(cwd, spec)) });
      }
      assert.deepEqual(pluginIds, ['matrix/mixed-components']);
      return { ...publicResponse(command, {}), exitCode: 250, stdout: JSON.stringify(partialValue('matrix/mixed-components')) };
    },
  });
  assert.deepEqual(adjacentInstalls, [expectedBatchIds, ['matrix/mixed-components']]);
  assert.equal(new Set(adjacentTraceFiles).size, 2);
  assert.equal(adjacentReport.status, 'failed');
  assert.equal(adjacentReport.cells[0].observed, 'installed');
  assert.deepEqual(adjacentReport.commandFailures.map(failure => [failure.pluginIds, failure.stage, failure.exitCode,
    failure.nativeCommandTrace.records[0].elapsedMs]), [[['matrix/mixed-components'], 'execute', 250, 2]]);
  assert(!JSON.stringify(adjacentReport).includes(sentinel));
  for (const traceFile of adjacentTraceFiles) await assert.rejects(fs.stat(traceFile), { code: 'ENOENT' });
});

// Test Value Gate: an observed Codex User failure needs its bounded trace only
// when the batched or single install includes matrix/single-hook.
test('retains bounded Windows Codex User matrix trace only when single-hook is installed', async t => {
  const unit = { platform: 'codex', scope: 'user', suite: 'matrix', traceEntry: process.execPath };
  const hook = { command: 'plugin.install', scope: 'user', pluginIds: ['matrix/single-hook'] };
  assert.equal(componentTraceMode(hook, unit), 'codex-component-install');
  assert.equal(componentTraceMode({ ...hook, pluginIds: ['matrix/single-hook', 'matrix/single-mcp'] }, unit), 'codex-component-install');
  for (const other of [
    { ...hook, command: 'plugin.remove' }, { ...hook, scope: 'project' },
    { ...hook, pluginIds: ['matrix/single-mcp', 'matrix/single-agent'] },
    { ...hook, pluginIds: ['other/single-hook'] },
  ]) assert.equal(componentTraceMode(other, unit), undefined);
  assert.equal(componentTraceMode(hook, { ...unit, suite: 'candidate' }), undefined);
  assert.equal(componentTraceMode(hook, { ...unit, traceEntry: undefined }), undefined);

  const runScenario = await componentScenarios(t);
  const sentinel = 'private_user_hook_payload';
  const sample = { category: 'windows-system-powershell', elapsedMs: 102, threw: false, exitCode: 0 };
  const traces = [];
  const expectedBatchIds = ['matrix/single-skill', 'matrix/single-agent', 'matrix/single-mcp', 'matrix/single-hook',
    'matrix/single-instruction', 'matrix/mixed-components', 'matrix/hook-only'];
  const matrixSpecs = [
    { name: 'single-skill', kinds: ['skill'] },
    { name: 'single-agent', kinds: ['agent'] },
    { name: 'single-mcp', kinds: ['mcp'] },
    { name: 'single-hook', kinds: ['hook'] },
    { name: 'single-instruction', kinds: ['instruction'] },
    { name: 'mixed-components', kinds: ['skill', 'agent', 'mcp', 'hook', 'instruction'] },
    { name: 'hook-only', kinds: ['hook'] },
  ];

  // 1. Batched matrix install includes matrix/single-hook and captures its bounded trace.
  const report = await runScenario({ ...unit, clientPath: process.env.PATH }, {
    executeCommand: async () => ({ exitCode: 0 }),
    async executeAw(_launcher, args, { env, cwd }) {
      const command = args.slice(0, args[0] === 'dev' ? 3 : 2).join('.');
      const traced = command === 'plugin.install' && args.includes('matrix/single-hook');
      assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_MODE, traced ? 'codex-component-install' : undefined);
      if (traced) {
        assert.deepEqual(JSON.parse(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_ENTRIES), [process.execPath]);
        const file = env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_FILE;
        traces.push(file);
        await fs.writeFile(file, [
          { phase: 'installation', state: 'installed' },
          { phase: 'finish', ...sample, argv: [sentinel], env: { SECRET: sentinel } },
          { phase: 'finish', ...sample, category: sentinel, stderr: sentinel },
        ].map(row => JSON.stringify(row)).join('\n') + '\n', { flag: 'wx' });
      } else assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_FILE, undefined);
      if (command === 'target.set') return publicResponse(command, { availability: [{ id: 'codex', installations: [] }] });
      await mockMatrixDevCommand(command, args, cwd);
      if (command !== 'plugin.install') return publicResponse(command, {});
      const pluginIds = args.slice(2, args.indexOf('--scope'));
      assert.deepEqual(pluginIds, expectedBatchIds);
      return { ...publicResponse(command, {}), exitCode: 4, stdout: JSON.stringify({
        schemaVersion: 2, command, status: 'partial', diagnostics: [{ code: 'operationPlanStale', message: sentinel }],
        data: { nodeResults: pluginIds.map(pluginId => ({ pluginId, target: 'codex', scope: 'user',
          execution: 'not-run', blockerCodes: ['operationPlanStale'] })) },
      }) };
    },
  });
  assert.equal(report.status, 'failed');
  assert.equal(traces.length, 1);
  const [failure] = report.commandFailures;
  assert.deepEqual(failure.pluginIds, expectedBatchIds);
  assert.equal(failure.exitCode, 4);
  assert.equal(failure.awReceipt.status, 'partial');
  assert.deepEqual(failure.awReceipt.diagnostics, [{ code: 'operationPlanStale' }]);
  assert.deepEqual(failure.nativeCommandTrace, { state: 'captured', installation: 'installed', records: [sample] });
  assert(!JSON.stringify(report).includes(sentinel));
  await assert.rejects(fs.stat(traces[0]), { code: 'ENOENT' });

  // 2. Subsequent single-plugin install without matrix/single-hook leaves nativeCommandTrace undefined.
  const remainingRoots = new Set(expectedBatchIds);
  const userPackageDir = (env, name) => path.join(env.CODEX_HOME, 'fixture-packages', name);
  const specFilePath = (env, spec, kind) => {
    const pkg = userPackageDir(env, spec.name);
    if (kind === 'agent') return path.join(env.CODEX_HOME, 'agents', `aw-matrix-${spec.name}-sample-agent.toml`);
    if (kind === 'skill') return path.join(pkg, 'skills', `${spec.name}-skill`, 'SKILL.md');
    if (kind === 'mcp') return path.join(pkg, '.mcp.json');
    if (kind === 'hook') return path.join(pkg, 'hooks', 'hooks.json');
    return path.join(pkg, 'scripts', 'aw-instructions.mjs');
  };
  const writeUserMockFiles = async (env, specsToWrite, revision) => {
    for (const spec of specsToWrite) {
      await fs.mkdir(userPackageDir(env, spec.name), { recursive: true });
      for (const kind of spec.kinds) {
        const file = specFilePath(env, spec, kind);
        await fs.mkdir(path.dirname(file), { recursive: true });
        const suffix = kind === 'skill' && spec.name === 'mixed-components' ? ' native edition' : '';
        await fs.writeFile(file, `qualification-${kind}-revision-${revision}${suffix}\n`);
      }
    }
  };
  const mockTarget = (env, spec) => {
    const state = { package: 'present', ownership: 'aw',
      components: spec.kinds.map(kind => ({ id: `${kind}:${kind === 'skill' ? `${spec.name}-skill` : `sample-${kind}`}`, presence: 'present' })),
      nativeIdentity: { packageId: spec.name, sourceLocation: userPackageDir(env, spec.name) } };
    return { pluginId: `matrix/${spec.name}`, target: 'codex', scope: 'user', execution: 'applied',
      observation: 'verified', content: 'satisfied', blockerCodes: [],
      deploymentObservations: [{ after: state }], deploymentReceipts: [{ after: state }] };
  };
  let installs = 0;
  const nontracedReport = await runScenario({ ...unit, clientPath: process.env.PATH }, {
    executeCommand: async () => ({ exitCode: 0 }),
    async executeAw(_launcher, args, { env, cwd }) {
      const command = args.slice(0, args[0] === 'dev' ? 3 : 2).join('.');
      if (command === 'target.set') return publicResponse(command, { availability: [{ id: 'codex', installations: [] }] });
      await mockMatrixDevCommand(command, args, cwd);
      if (command === 'source.sync') {
        await writeUserMockFiles(env, [matrixSpecs.find(spec => spec.name === 'mixed-components')], 2);
        return publicResponse(command, {});
      }
      if (command === 'plugin.status') {
        return publicResponse(command, settledStatus(matrixSpecs.map(spec => mockTarget(env, spec))));
      }
      if (command === 'plugin.sync') {
        return publicResponse(command, { remainingTargets: [], changes: { outputs: 'none' },
          nodeResults: matrixSpecs.map(spec => mockTarget(env, spec)) });
      }
      if (command === 'plugin.remove') {
        const removeIds = args.slice(2, args.indexOf('--scope'));
        for (const id of removeIds) {
          remainingRoots.delete(id);
          const spec = matrixSpecs.find(item => `matrix/${item.name}` === id);
          if (spec.kinds.includes('agent')) await fs.rm(specFilePath(env, spec, 'agent'), { force: true });
          await fs.rm(userPackageDir(env, spec.name), { recursive: true, force: true });
        }
        return publicResponse(command, {
          requirements: { roots: [...remainingRoots] }, remainingTargets: [],
          nodeResults: removeIds.map(pluginId => ({ pluginId, target: 'codex', scope: 'user', execution: 'applied',
            blockerCodes: [], deploymentPlans: [], deploymentReceipts: [{ after: { package: 'absent', registration: 'absent', ownership: 'none' } }] })),
        });
      }
      if (command !== 'plugin.install') return publicResponse(command, {});
      installs += 1;
      const pluginIds = args.slice(2, args.indexOf('--scope'));
      if (installs === 1) {
        assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_MODE, 'codex-component-install');
        await writeUserMockFiles(env, matrixSpecs, 1);
        return publicResponse(command, { remainingTargets: [], nodeResults: matrixSpecs.map(spec => mockTarget(env, spec)) });
      }
      assert.deepEqual(pluginIds, ['matrix/mixed-components']);
      assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_MODE, undefined);
      assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_FILE, undefined);
      return { ...publicResponse(command, {}), exitCode: 4, stdout: JSON.stringify({
        schemaVersion: 2, command, status: 'partial', diagnostics: [{ code: 'operationPlanStale', message: sentinel }],
        data: { nodeResults: [{ pluginId: 'matrix/mixed-components', target: 'codex', scope: 'user',
          execution: 'not-run', blockerCodes: ['operationPlanStale'] }] },
      }) };
    },
  });
  assert.equal(installs, 2);
  assert.equal(nontracedReport.status, 'failed');
  assert.equal(nontracedReport.commandFailures.length, 1);
  assert.deepEqual(nontracedReport.commandFailures[0].pluginIds, ['matrix/mixed-components']);
  assert.equal(nontracedReport.commandFailures[0].nativeCommandTrace, undefined);
  assert(!JSON.stringify(nontracedReport).includes(sentinel));
});

// A blocked target preference is just one AW command. Its evidence must
// distinguish missing samples from a started native check without other targets.
test('retains Grok target selection evidence with or without a Windows command trace', async t => {
  const runScenario = await componentScenarios(t);
  const sentinel = 'private_grok_discovery_payload';
  const sample = { category: 'grok-version', elapsedMs: 5010, threw: true, exitCode: 124, timedOut: true, reason: 'timeout' };
  for (const traceState of ['captured', 'not-created', 'disabled']) {
    const traced = traceState === 'captured';
    const traceEnabled = traceState !== 'disabled';
    const calls = [];
    const report = await runScenario({ platform: 'grok', scope: 'user', suite: 'matrix',
      clientPath: process.env.PATH, ...(traceEnabled ? { traceEntry: process.execPath } : {}) }, {
      executeCommand: async () => ({ exitCode: 0 }),
      async executeAw(_launcher, args, { env }) {
        const command = args.slice(0, 2).join('.');
        calls.push(command);
        assert.equal(command, 'target.set');
        assert.equal(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_MODE, traceEnabled ? 'grok-component-discovery' : undefined);
        if (traced) await fs.writeFile(env.AW_NATIVE_QUALIFICATION_MANAGED_TRACE_FILE, [
          { phase: 'finish', ...sample, stdout: sentinel, env: sentinel, cleanupKind: 'identity-lookup' },
          { phase: 'finish', ...sample, category: 'claude-plugin-list', stderr: sentinel },
        ].map(item => JSON.stringify(item)).join('\n') + '\n', { flag: 'wx' });
        return { ...publicResponse(command, {}), exitCode: 3, stdout: JSON.stringify({
          schemaVersion: 2, command, status: 'blocked', diagnostics: [], data: { availability: [
            { id: 'claude', availability: 'unknown', installations: [], diagnostics: [{ code: 'clientProbeFailed', message: sentinel }] },
            { id: 'grok', availability: 'unknown', ...(traced ? { installations: [{ product: 'cli', availability: 'unknown',
              id: sentinel, reasonCodes: ['clientProbeFailed', sentinel], entry: { executable: sentinel }, version: sentinel }] }
              : { installations: [], diagnostics: [{ code: 'clientEntryUnresolved', message: sentinel, detail: { path: sentinel } },
                { code: sentinel }, { code: { raw: sentinel } }, null] }) },
          ] },
        }) };
      },
    });
    assert.deepEqual(calls, ['target.set']);
    assert.equal(report.status, 'failed');
    const [failure] = report.commandFailures;
    assert.deepEqual(failure.awReceipt, { status: 'blocked', targetAvailability: { target: 'grok', availability: 'unknown',
      ...(traced ? { installations: [{ availability: 'unknown', reasonCodes: ['clientProbeFailed'] }] }
        : { installations: [], diagnosticCodes: ['clientEntryUnresolved'] }) } });
    const expectedTrace = traceEnabled ? { state: traceState, records: traced ? [sample] : [] } : undefined;
    assert.deepEqual(failure.nativeCommandTrace, expectedTrace);
    assert(!JSON.stringify(report).includes(sentinel));
  }
});

// Test Value Gate: non-Grok targets (such as Copilot) must also filter and
// redact targetAvailability and target-selection receiptCodes on target.set.
test('extracts non-Grok targetAvailability and target-selection receiptCodes without raw leaks', () => {
  const sentinel = 'private_copilot_discovery_payload';
  const discoveryReasons = ['clientDiscoveryIncomplete', 'clientEntryUnresolved', 'clientIdentityUnconfirmed',
    'clientInstallInterfaceUnsupported', 'clientNotFound', 'clientProbeFailed', 'clientVersionUnknown', 'clientVersionUnsupported'];
  const evidence = componentReceiptEvidence({
    status: 'blocked',
    diagnostics: [{ code: 'targetUnavailable', message: sentinel }, { code: sentinel }],
    data: { availability: [
      { id: 'codex', availability: 'available', installations: [] },
      { id: 'copilot', availability: 'unsupported',
        diagnostics: [...discoveryReasons.slice(0, 8).map(code => ({ code, message: sentinel })), { code: sentinel }],
        installations: [
          { product: 'ide', availability: 'missing', reasonCodes: ['clientNotFound'] },
          { product: 'cli', availability: 'missing', reasonCodes: [...discoveryReasons, sentinel] },
        ] },
    ] },
  }, { command: 'target.set', scope: 'user' }, 'copilot');
  assert.deepEqual(evidence, {
    awReceipt: {
      status: 'blocked',
      diagnostics: [{ code: 'targetUnavailable' }],
      targetAvailability: {
        target: 'copilot',
        availability: 'unsupported',
        installations: [{ availability: 'missing', reasonCodes: discoveryReasons }],
        diagnosticCodes: discoveryReasons,
      },
    },
  });
  assert(!JSON.stringify(evidence).includes(sentinel));
});

test('retains non-Grok targetAvailability and target-selection receiptCodes when target.set blocks', async t => {
  const sentinel = 'private_copilot_discovery_payload';
  const runScenario = await componentScenarios(t);
  const report = await runScenario({ platform: 'copilot', scope: 'user', suite: 'matrix', clientPath: process.env.PATH }, {
    executeCommand: async () => ({ exitCode: 0 }),
    async executeAw(_launcher, args) {
      const command = args.slice(0, 2).join('.');
      assert.equal(command, 'target.set');
      return { ...publicResponse(command, {}), exitCode: 3, stdout: JSON.stringify({
        schemaVersion: 2, command, status: 'blocked',
        diagnostics: [{ code: 'targetUnavailable', message: sentinel }, { code: sentinel }],
        data: { availability: [
          { id: 'grok', availability: 'unknown', installations: [], diagnostics: [{ code: 'clientNotFound' }] },
          { id: 'copilot', availability: 'missing',
            diagnostics: [{ code: 'clientNotFound', message: sentinel }, { code: 'clientVersionUnsupported', detail: { path: sentinel } }, { code: sentinel }],
            installations: [{ product: 'cli', availability: 'unknown', id: sentinel,
              reasonCodes: ['clientProbeFailed', 'clientVersionUnknown', sentinel], entry: { executable: sentinel } }] },
        ] },
      }) };
    },
  });
  assert.equal(report.status, 'failed');
  const [failure] = report.commandFailures;
  assert.deepEqual(failure.awReceipt, {
    status: 'blocked',
    diagnostics: [{ code: 'targetUnavailable' }],
    targetAvailability: {
      target: 'copilot',
      availability: 'missing',
      installations: [{ availability: 'unknown', reasonCodes: ['clientProbeFailed', 'clientVersionUnknown'] }],
      diagnosticCodes: ['clientNotFound', 'clientVersionUnsupported'],
    },
  });
  assert(!JSON.stringify(report).includes(sentinel));
});

// Test Value Gate: both observed Claude hook-removal cleanup failures must
// retain the existing bounded native trace across single and batched removals.
test('selects the Claude cleanup trace for each Project matrix hook removal including batches', () => {
  const unit = { traceEntry: process.execPath, platform: 'claude', scope: 'project', suite: 'matrix' };
  const command = { command: 'plugin.remove', scope: 'project', pluginIds: ['matrix/single-hook'] };
  for (const ids of [['matrix/hook-only'], ['matrix/single-hook'], ['matrix/hook-only', 'matrix/single-mcp'],
    ['matrix/single-hook', 'matrix/hook-only']]) {
    assert.equal(componentTraceMode({ ...command, pluginIds: ids }, unit), 'claude-component-remove');
  }
  for (const ineligible of [
    { ...unit, traceEntry: undefined }, { ...unit, platform: 'codex' },
    { ...unit, scope: 'user' }, { ...unit, suite: 'candidate' },
  ]) assert.equal(componentTraceMode(command, ineligible), undefined);
  for (const ineligible of [
    { ...command, command: 'plugin.install' }, { ...command, scope: 'user' },
    { ...command, pluginIds: [] }, { ...command, pluginIds: ['matrix/single-skill', 'matrix/single-mcp'] },
    { ...command, pluginIds: ['matrix/single-agent'] }, { ...command, pluginIds: ['other/single-hook'] },
  ]) assert.equal(componentTraceMode(ineligible, unit), undefined);
});

// Removal may return exit 0 before a retained-file assertion fails. Its native
// evidence must survive even when batched with other matrix fixtures; the install
// trace must bind to the selected candidate.
test('binds Copilot traces to the two hosted User commands including batched matrix removals', () => {
  for (const [suite, command, pluginIds, positiveBatches, negativeBatches, mode] of [
    ['matrix', 'plugin.remove', ['matrix/single-skill'], [['matrix/single-skill', 'matrix/single-hook']],
      [['other/single-skill'], ['matrix/single-hook', 'matrix/single-agent']], 'copilot-component-remove'],
    ['candidate', 'plugin.install', ['qualification-official/agent-skill-toolkit', 'qualification-official/aw-skill-eval-runner'], [],
      [['other/single-skill'], ['qualification-official/agent-skill-toolkit']], 'copilot-component-install'],
  ]) {
    const unit = { traceEntry: process.execPath, platform: 'copilot', scope: 'user', suite };
    const request = { command, scope: 'user', pluginIds };
    assert.equal(componentTraceMode(request, unit), mode);
    for (const batchIds of positiveBatches) assert.equal(componentTraceMode({ ...request, pluginIds: batchIds }, unit), mode);
    for (const other of [{ ...unit, scope: 'project' }, { ...unit, suite: 'frozen' }, { ...unit, traceEntry: undefined }]) {
      assert.equal(componentTraceMode(request, other), undefined);
    }
    for (const other of [{ ...request, scope: 'project' }, ...negativeBatches.map(ids => ({ ...request, pluginIds: ids }))]) {
      assert.equal(componentTraceMode(other, unit), undefined);
    }
  }
});

test('retains bounded Copilot evidence across a zero-exit remove and a partial batch install', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-copilot-trace-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'trace.jsonl');
  const sentinel = 'private_trace_payload';
  const timeout = { category: 'copilot-plugin-list', elapsedMs: 5001, threw: true, exitCode: 124, reason: 'timeout',
    timedOut: true, cleanupUnconfirmed: false };
  const install = { category: 'copilot-plugin-install', elapsedMs: 4001, threw: false, exitCode: 1 };
  await fs.writeFile(file, [timeout, install, { ...timeout, category: sentinel }].map(record =>
    JSON.stringify({ phase: 'finish', ...record, stdout: sentinel, argv: [sentinel], errorCode: sentinel })).join('\n'));
  const removal = { command: 'plugin.remove', scope: 'user', pluginIds: ['matrix/single-skill'] };
  const report = { status: 'failed' };
  await recordComponentTrace(report, removal, undefined, file, 'copilot-component-remove');
  assert.deepEqual(report, { status: 'failed', nativeCommandTrace: { ...removal, state: 'captured', records: [timeout] } });
  const failure = { command: 'plugin.install', exitCode: 4, awReceipt: { status: 'partial' } };
  const batch = { commandFailures: [failure] };
  await recordComponentTrace(batch, { command: 'plugin.install' }, failure, file, 'copilot-component-install');
  assert.deepEqual(failure, { command: 'plugin.install', exitCode: 4, awReceipt: { status: 'partial' },
    nativeCommandTrace: { state: 'captured', records: [timeout, install] } });
});

// Test Value Gate: an explicit write scope is independent of the context used to inspect status.
test('scopes removal failure evidence to the requested target and retains command diagnostics', () => {
  const pluginId = 'matrix/hook-only';
  const diagnostics = [{ code: 'processCleanupUnconfirmed', severity: 'error' }];
  const target = { pluginId, target: 'claude', execution: 'failed' };
  const rows = [{ ...target, scope: 'user', blockerCodes: ['platformExecutionFailed'] },
    { ...target, scope: 'project', blockerCodes: ['processCleanupUnconfirmed'] }];
  const value = { schemaVersion: 2, command: 'plugin.remove', status: 'failed', diagnostics, data: { nodeResults: rows } };
  const request = { command: 'plugin.remove', scope: 'project', pluginIds: [pluginId] };
  const removal = componentReceiptEvidence(value, request, 'claude').awReceipt;
  assert.deepEqual(removal, { status: 'failed', diagnostics, targets: [rows[1]] });
  const status = componentReceiptEvidence({ ...value, command: 'plugin.status' },
    { command: 'plugin.status', context: 'project', pluginIds: [pluginId] }, 'claude').awReceipt;
  assert.deepEqual(status.targets, rows);
});

// Test Value Gate: optional runtime failure cannot be reported as observed or assigned to a different scope.
test('requires OpenCode explicit observation to report a scoped runtime outcome', () => {
  const ctx = { scope: 'project' };
  const pluginId = 'qualification/fixture';
  const diagnostic = { code: 'opencodePluginLoadFailed', severity: 'warning', subject: { target: 'opencode', pluginId, scope: 'project' } };
  assert.deepEqual(expectedOpenCodeObservation({ diagnostics: [] }, ctx, pluginId), { activation: 'enabled', load: 'observed' });
  assert.deepEqual(expectedOpenCodeObservation({ diagnostics: [diagnostic] }, ctx, pluginId), { activation: 'unknown', load: 'not-observed' });
  diagnostic.code = 'opencodeNativeObservationFailed';
  assert.deepEqual(expectedOpenCodeObservation({ diagnostics: [diagnostic] }, ctx, pluginId), { activation: 'unknown', load: 'unknown' });
  diagnostic.subject.scope = 'user';
  assert.throws(() => expectedOpenCodeObservation({ diagnostics: [diagnostic] }, ctx, pluginId));
});

// Test Value Gate: the grader must fail when a status from the real runner
// calls an installed but disabled target ready, or omits its installed facts.
test('grades disabled status separately from intact native installation facts', () => {
  const ctx = { platform: 'antigravity', scope: 'user', pluginName: 'fixture', skillName: 'fixture' };
  const pluginId = 'qualification/fixture';
  const target = statusTarget({ pluginId, target: 'antigravity', scope: 'user',
    deploymentObservations: [{ products: [{ id: 'cli', product: 'cli', version: '1.3.4' }],
      after: { package: 'present', registration: 'present', ownership: 'aw', nativeIdentity: { packageId: 'fixture' },
        components: [{ id: 'skill:fixture', presence: 'present', reasonCodes: [] }], consumers: [{ productId: 'cli', activation: 'disabled' }] } }] },
  'action-required');
  const result = { schemaVersion: 2, command: 'plugin.status', status: 'success', diagnostics: [],
    nextActions: [{ kind: 'command', argv: ['aw', 'plugin', 'sync', pluginId, '--context', 'user', '--target', 'antigravity'] }],
    data: { schemaVersion: 3, context: 'user', coverage: { scopes: ['user'] }, allSatisfied: false, inSync: false,
      targetCounts: statusCounts('target', { actionRequired: 1 }), rootCounts: statusCounts('root', { actionRequired: 1 }),
      inventory: statusInventory([target]) } };
  const expected = { summary: 'action-required', activation: 'disabled' };
  assert.equal(assertPublicStatus(result, ctx, pluginId, expected).deployment.registration, 'present');
  target.summary = 'ready';
  assert.throws(() => assertPublicStatus(result, ctx, pluginId, expected), { code: 'ERR_ASSERTION' });
  target.summary = 'action-required';
  target.own.deployments[0].platformObservation.after.registration = 'unknown';
  assert.throws(() => assertPublicStatus(result, ctx, pluginId, expected), { code: 'ERR_ASSERTION' });
});

// Test Value Gate: the v3 response aggregates a real target blocker at both
// levels while still reporting the installed Project package.
test('grades Grok Project authorization denial at the plugin and scoped target', () => {
  const ctx = { platform: 'grok', scope: 'project', pluginName: 'fixture', skillName: 'fixture' };
  const pluginId = 'qualification/fixture';
  const blocker = 'grokProjectAuthorizationDenied';
  const target = statusTarget({ pluginId, target: 'grok', scope: 'project', blockerCodes: [blocker],
    deploymentObservations: [{ products: [{ id: 'cli', product: 'cli', version: '1.0.77' }],
      after: { package: 'present', registration: 'not-applicable', ownership: 'aw', nativeIdentity: { packageId: 'fixture' },
        components: [{ id: 'skill:fixture', presence: 'present', reasonCodes: [] }],
        consumers: [{ productId: 'cli', activation: 'disabled', load: 'not-observed' }] } }] }, 'blocked');
  const [entry] = statusInventory([target]);
  entry.blockerCodes = [blocker];
  const result = { schemaVersion: 2, command: 'plugin.status', status: 'blocked',
    data: { schemaVersion: 3, context: 'project', coverage: { scopes: ['user', 'project'] }, allSatisfied: false, inSync: false,
      targetCounts: statusCounts('target', { blocked: 1 }), rootCounts: statusCounts('root', { blocked: 1 }), inventory: [entry] } };
  const expected = { summary: 'blocked', blockerCodes: [blocker], activation: 'disabled', load: 'not-observed' };
  assert.equal(assertPublicStatus(result, ctx, pluginId, expected).deployment.package, 'present');
  entry.blockerCodes = [];
  assert.throws(() => assertPublicStatus(result, ctx, pluginId, expected), { code: 'ERR_ASSERTION' });
  entry.blockerCodes = [blocker];
  target.blockerCodes = [];
  assert.throws(() => assertPublicStatus(result, ctx, pluginId, expected), { code: 'ERR_ASSERTION' });
});

// Test Value Gate: Antigravity's inventory path, rather than the AW staging
// file or version alone, must prove the rendered body in both fresh scopes.
test('checks Antigravity effective User scope and actual dynamic installed bytes', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-public-antigravity-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pluginName = 'fixture'; const skillName = 'fixture-skill'; const installed = path.join(root, 'native-copy');
  const file = path.join(installed, 'skills', skillName, 'SKILL.md');
  const expected = path.join(root, 'rendered-SKILL.md');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(expected, 'current rendered revision 3'); await fs.writeFile(file, 'stale revision 2');
  const row = { name: pluginName, version: '0.1.1', enabled: true, source: 'antigravity', path: installed };
  const calls = []; const ctx = { root, platform: 'antigravity', scope: 'user', pluginName, skillName,
    publicSkillFile: expected, project: path.join(root, 'target'), neutral: path.join(root, 'neutral'),
    async command(args, cwd) { calls.push({ args, cwd }); return { stdout: JSON.stringify([row]) }; } };
  for (const cwd of [ctx.project, ctx.neutral]) {
    assert.equal((await readPublicNativeState(ctx, cwd, 3, { active: true })).active, true);
    await assert.rejects(readDynamicConsumerContent(ctx, cwd, 3), /dynamic-consumer-content-mismatch/u);
  }
  await fs.copyFile(expected, file);
  for (const cwd of [ctx.project, ctx.neutral]) {
    assert.equal((await readDynamicConsumerContent(ctx, cwd, 3)).path, file);
  }
  row.enabled = false;
  await assert.rejects(readPublicNativeState(ctx, ctx.neutral, 3, { active: true }), /native-management-scope-mismatch/u);
  row.enabled = true; row.version = '0.1.0';
  await assert.rejects(readPublicNativeState(ctx, ctx.project, 3, { active: true }), /native-management-version-mismatch/u);
  assert(calls.every(call => call.args.join(' ') === 'plugin list --json'));
  assert(calls.some(call => call.cwd === ctx.project) && calls.some(call => call.cwd === ctx.neutral));
});

test('exposes the fixed Antigravity entry as agy in the isolated public PATH', { skip: process.platform === 'win32' }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-public-agy-bin-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const entry = path.join(root, 'antigravity'); await fs.writeFile(entry, 'fixed entry fixture');
  const ctx = { root, platform: 'antigravity', env: {}, launcher: { executable: entry, prefix: [] } };
  assert.equal(await preparePublicClientPath(ctx), entry);
  assert.equal(await fs.realpath(path.join(root, 'client-bin', 'agy')), entry);
});

// Test Value Gate: the isolated public PATH must expose POSIX system helpers
// required by the real client without inheriting user or unrelated client bins.
test('prepares an isolated POSIX client PATH with system administration helpers', {
  skip: process.platform === 'win32',
}, async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-public-client-path-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const entry = path.join(root, 'acquired-entry');
  await fs.writeFile(entry, 'isolated client fixture');
  const clientBin = path.join(root, 'private-bin');
  const ctx = { root, clientBin, platform: 'claude', env: { PATH: '/unrelated/client-bin' },
    launcher: { executable: process.execPath, prefix: [entry] } };
  assert.equal(await preparePublicClientPath(ctx), entry);
  assert.deepEqual(ctx.env.PATH.split(path.delimiter), [clientBin, path.dirname(process.execPath),
    '/usr/bin', '/bin', '/usr/sbin', '/sbin']);
  assert.equal(await fs.realpath(path.join(clientBin, 'claude')), entry);
});

// Acquisition publishes once before scopes are dispatched. Neither scope needs
// to reopen the original native executable to materialize a second launcher.
test('uses the prepared acquisition entry for concurrent public scopes', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-prepared-client-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const original = path.join(root, 'original');
  const clientBin = path.join(root, 'tool');
  await fs.writeFile(original, 'complete-client-bytes');
  const preparedClient = await preparePublicClientEntry({ clientBin, platform: 'claude', launcher: { executable: original, prefix: [] } });
  const scopes = await Promise.all(['user', 'project'].map(async scope => {
    const project = await fs.mkdtemp(path.join(root, scope));
    const env = await prepareEnvironment(project);
    const entry = await preparePublicClientPath({ root: project, platform: 'claude', project, env, preparedClient });
    return { entry, bytes: await fs.readFile(entry, 'utf8'), env };
  }));
  assert(scopes.every(item => item.entry === preparedClient.entry && item.bytes === 'complete-client-bytes'));
  assert.notEqual(scopes[0].env.AW_HOME, scopes[1].env.AW_HOME);
});

// Test Value Gate: batch discovery must preserve both acquisition prefixes,
// including the npm package behind the Windows Pi shim when the runner's
// temporary directory and the resolved package entry have different spellings.
test('exposes both acquired clients in one isolated public PATH', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-public-batch-path-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const claudeBin = path.join(root, 'claude-tool');
  const piBin = path.join(root, 'pi-tool');
  const piBinAlias = path.join(root, 'pi-bin-alias');
  const piPackage = path.join(piBin, 'node_modules', ...clients.pi.package.split('/'));
  const piEntry = path.join(piPackage, 'cli.js');
  const claudeEntry = path.join(root, 'acquired-claude');
  const runnerGit = path.join(root, 'runner-git');
  const unrelated = path.join(root, 'unrelated');
  await fs.mkdir(piPackage, { recursive: true });
  await fs.symlink(piBin, piBinAlias, process.platform === 'win32' ? 'junction' : 'dir');
  await fs.mkdir(runnerGit);
  await fs.writeFile(path.join(runnerGit, 'git.exe'), 'Git fixture');
  await fs.writeFile(claudeEntry, 'Claude fixture');
  await fs.writeFile(piEntry, '#!/usr/bin/env node\n');
  await fs.writeFile(path.join(piPackage, 'package.json'), JSON.stringify({ name: clients.pi.package, bin: { pi: 'cli.js' } }));
  const env = { PATH: [unrelated, runnerGit].join(path.delimiter), PATHEXT: '.exe;.cmd', SystemRoot: root };
  const base = { root, env, project: root };
  const [claude, pi] = await preparePublicClientPaths([
    { ...base, platform: 'claude', clientBin: claudeBin, launcher: { executable: claudeEntry, prefix: [] } },
    { ...base, platform: 'pi', clientBin: piBinAlias, launcher: { executable: process.execPath, prefix: [piEntry] } },
  ]);
  const directories = env.PATH.split(path.delimiter);
  assert.deepEqual(directories.slice(0, 2), [claudeBin, piBinAlias]);
  assert(!directories.includes(unrelated));
  assert.deepEqual(await fs.readFile(claude), await fs.readFile(claudeEntry));
  if (process.platform === 'win32') {
    const { resolveWindowsPathCommand, resolveWindowsNpmCommand } = await import('../../packages/cli/dist/src/utils/windows-npm-shim.js');
    assert.equal(await fs.realpath(await resolveWindowsPathCommand('claude', root, env)), claude);
    const launcher = await resolveWindowsNpmCommand({ command: 'pi', binName: 'pi', packageName: clients.pi.package, cwd: root, env });
    assert.deepEqual(launcher, { command: process.execPath, argsPrefix: [await fs.realpath(piEntry)] });
  } else assert.equal(pi, await fs.realpath(piEntry));
});

test('Grok only offers trust recovery for a fully explained dependency chain', () => {
  const row = (pluginId, blocker) => ({ pluginId, scope: 'user', target: 'grok', blockerCodes: [blocker] });
  const parent = row('official/agent-subagent', 'nativeTrustRequired');
  const child = row('official/agent-explore', 'dependencyInstallFailed');
  const grandchild = row('official/consumer', 'dependencyInstallFailed');
  const value = { data: { nodeResults: [grandchild, child, parent] }, diagnostics: [] };
  const edges = new Map([[parent.pluginId, []], [child.pluginId, [parent.pluginId]], [grandchild.pluginId, [child.pluginId]]]);
  assert.deepEqual(grokTrustTargets(value, edges, new Set()), [parent]);
  const propagated = { ...child, execution: 'not-run', blockerCodes: ['dependencyInstallFailed', 'nativeTrustRequired'] };
  const mixed = { ...value, data: { nodeResults: [grandchild, propagated, parent] } };
  assert.deepEqual(grokTrustTargets(mixed, edges, new Set()), [parent]);
  assert.deepEqual(grokTrustTargets(mixed, new Map([...edges, [child.pluginId, []]]), new Set()), []);
  assert.deepEqual(grokTrustTargets({ ...mixed, data: { nodeResults: [{ ...propagated, execution: 'partial' }, parent] } }, edges, new Set()), []);
  assert.deepEqual(grokTrustTargets(value, edges, new Set([parent.pluginId])), []);
  assert.deepEqual(grokTrustTargets(value, new Map([...edges, [child.pluginId, []]]), new Set()), []);
  value.data.nodeResults.push(row('official/unrelated', 'operationPlanStale'));
  assert.deepEqual(grokTrustTargets(value, edges, new Set()), []);
  value.data.nodeResults.pop();
  value.diagnostics.push({ code: 'portableWriteFailed', severity: 'error' });
  assert.deepEqual(grokTrustTargets(value, edges, new Set()), []);
});

function removalFixture(platform = 'codex', scope = 'user', {
  root = path.join(os.tmpdir(), 'aw-public-state-fixture'), pluginName = 'aw-qualification', version = '0.1.1',
} = {}) {
  const pluginId = `qualification/${pluginName}`;
  const project = path.join(root, 'project');
  const neutral = path.join(root, 'neutral');
  const calls = [];
  const row = { name: pluginName, pluginId: `${pluginName}@fixture`, installed: true,
    version, enabled: false };
  const rows = new Map([[project, [structuredClone(row)]], [neutral, [structuredClone(row)]]]);
  const ctx = { platform, scope, pluginName, project, neutral, async command(args, cwd) {
    calls.push({ args, cwd });
    const current = rows.get(cwd);
    assert(current, 'Removal must read a fresh target or neutral scope.');
    return { stdout: JSON.stringify(platform === 'codex' ? { installed: current } : current) };
  } };
  const bindingId = 'fixture-binding';
  const physicalKey = 'fixture-physical';
  const activationKey = `fixture-activation-${scope}`;
  const product = { id: `${platform}-cli`, product: 'cli', version: clients[platform].version };
  const effect = { id: 'fixture-deactivate', kind: 'deactivate', physicalKey, activationKey };
  const plan = { bindingId, physicalKey, products: [product], expected: { components: [], omitted: [], unmet: [] },
    effects: [effect], sharedReferences: 'unknown' };
  const subject = { pluginId, target: platform, scope };
  const receipt = { bindingId, products: [product], after: { physicalKey, package: 'present',
    registration: 'present', ownership: 'aw',
    consumers: [{ productId: product.id, activationKey, activation: 'disabled', trust: 'unknown', load: 'unknown' }],
    nativeIdentity: { route: `${platform}-marketplace`, packageId: pluginName } },
  effects: [{ id: effect.id, status: 'applied', mutation: 'confirmed', diagnostics: [] }], unmet: [],
  diagnostics: [{ code: 'sharedReferenceUnknown', severity: 'warning', subject }] };
  const target = { pluginId, target: platform, scope, delivery: { kind: 'native', platform },
    execution: 'applied', observation: 'unknown', content: 'unknown', blockerCodes: [],
    deploymentPlans: [plan], deploymentReceipts: [receipt] };
  const result = { command: 'plugin.remove', status: 'success', data: {
    schemaVersion: 3, request: { plugins: [pluginId], targets: [platform], scope }, nodeResults: [target] } };
  return { ctx, pluginId, result, plan, receipt, target, rows, calls };
}

// Test Value Gate: a successful removal and a disabled native inventory cannot
// establish that the independent Project activation and declaration are gone,
// or that the previously shared User provider still satisfies its requirement.
test('requires fresh cleanup and surviving provider evidence for Codex Project dependent removal', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-shared-provider-removal-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dependent = removalFixture('codex', 'project', { root, pluginName: 'aw-qualification-dependent', version: '0.1.0' });
  const pluginName = 'aw-qualification';
  const pluginId = `qualification/${pluginName}`;
  const skillName = pluginName;
  const dependentId = dependent.pluginId;
  const registrationId = `${dependent.ctx.pluginName}@fixture`;
  dependent.receipt.after.nativeIdentity.registrationId = registrationId;
  const removal = dependent.result;
  removal.data.changes = { requirements: 'changed' };
  removal.data.requirements = { state: 'valid', roots: [] };
  const userProvider = {
    products: dependent.plan.products,
    after: { physicalKey: 'provider-physical', package: 'present', registration: 'present', ownership: 'aw',
      nativeIdentity: { packageId: pluginName }, components: [{ id: `skill:${skillName}`, presence: 'present', reasonCodes: [] }],
      consumers: [{ productId: 'codex-cli', activation: 'enabled', activationKey: 'user-provider-activation' }] },
  };
  const providerTarget = statusTarget({ pluginId, scope: 'user', target: 'codex', deploymentObservations: [structuredClone(userProvider)] });
  const declarations = [{ scope: 'user', state: 'valid', roots: [pluginId] }, { scope: 'project', state: 'valid', roots: [] }];
  const ctx = { ...dependent.ctx, scope: 'user', pluginName, skillName, async aw(args) {
    assert.deepEqual(args, ['plugin', 'status', '--context', 'project']);
    return { command: 'plugin.status', data: { schemaVersion: 3, requirements: { declarations }, inventory: statusInventory([providerTarget]) } };
  } };
  const verify = () => verifyCodexSharedProviderRemoval(ctx,
    { pluginId, dependentId, userProvider, dependentDeployment: dependent.receipt, removal });
  assert.equal((await verify()).native.retainedRegistration, true);
  declarations[1].roots.push(dependentId);
  await assert.rejects(verify, { code: 'ERR_ASSERTION' });
  declarations[1].roots.pop();
  providerTarget.own.deployments[0].platformObservation.after.physicalKey = 'replacement-physical';
  await assert.rejects(verify, { code: 'ERR_ASSERTION' });
  providerTarget.own.deployments[0].platformObservation.after.physicalKey = userProvider.after.physicalKey;
  const config = path.join(ctx.project, '.codex', 'config.toml');
  await fs.mkdir(path.dirname(config), { recursive: true });
  await fs.writeFile(config, `[plugins."${registrationId}"]\nenabled = false\n`);
  await assert.rejects(verify, { code: 'ERR_ASSERTION' });
});

// Test Value Gate: a successful shared-retention remove may leave its exact
// disabled registration, but both fresh working directories must be off.
test('accepts shared retention only with matching removal evidence and fresh disabled scopes', async (t) => {
  for (const platform of ['codex', 'copilot']) for (const scope of ['user', 'project']) {
    await t.test(`${platform} ${scope}`, async () => {
      const fixture = removalFixture(platform, scope);
      const observed = await readPublicRemovedNativeScope(fixture.ctx, 3, fixture.result, fixture.pluginId);
      assert.equal(observed.retainedRegistration, true);
      assert.deepEqual(observed.target, { level: 'native-management-state', active: false,
        present: true, version: '0.1.1' });
      assert.deepEqual(observed.neutral, observed.target);
      assert.deepEqual(fixture.calls, [fixture.ctx.project, fixture.ctx.neutral].map((cwd) => ({
        args: ['plugin', 'list', '--json'], cwd,
      })));
    });
  }
  const fixture = removalFixture();
  fixture.plan.sharedReferences = 'present';
  fixture.receipt.diagnostics[0].code = 'sharedPackageRetained';
  assert.equal((await readPublicRemovedNativeScope(fixture.ctx, 3, fixture.result, fixture.pluginId)).retainedRegistration, true);
});

test('requires native absence for an exclusive removal', async () => {
  const fixture = removalFixture();
  fixture.plan.sharedReferences = 'none';
  fixture.plan.effects = [{ id: 'fixture-unregister', kind: 'unregister' }];
  fixture.receipt.after.package = 'absent';
  fixture.receipt.after.registration = 'absent';
  await assert.rejects(readPublicRemovedNativeScope(fixture.ctx, 3, fixture.result, fixture.pluginId), { code: 'ERR_ASSERTION' });
  fixture.rows.set(fixture.ctx.project, []);
  fixture.rows.set(fixture.ctx.neutral, []);
  assert.deepEqual(await readPublicRemovedNativeScope(fixture.ctx, 3, fixture.result, fixture.pluginId), {
    retainedRegistration: false,
    target: { level: 'native-management-state', active: false, present: false },
    neutral: { level: 'native-management-state', active: false, present: false },
  });
});

// A retained native package and a removed Codex role may coexist in one receipt.
test('binds retained marketplace bytes to this package and its separately removed contribution', () => {
  const { ctx, pluginId, plan, target, receipt } = removalFixture('codex', 'project');
  const directory = path.join(ctx.project, 'marketplace', 'plugins', ctx.pluginName);
  const role = path.join(ctx.project, '.codex', 'agents', 'fixture.toml');
  const before = { physicalKey: plan.physicalKey, directory, contributions: new Set([role]) };
  const matches = input => confirmedSharedRetention({ ...ctx, id: pluginId }, input, before);
  receipt.after.nativeIdentity.sourceLocation = directory;
  plan.effects.push({ id: 'role', kind: 'remove-owned', destination: role });
  receipt.effects.push({ id: 'role', status: 'applied', mutation: 'confirmed' });
  assert(matches(target));
  for (const change of [
    row => { row.deploymentPlans[0].sharedReferences = 'none'; },
    row => { row.deploymentReceipts[0].after.ownership = 'foreign'; },
    row => { row.deploymentReceipts[0].after.nativeIdentity.sourceLocation += '-other'; },
    row => { row.deploymentReceipts[0].after.consumers[0].activation = 'enabled'; },
    row => { row.deploymentReceipts[0].effects[0].mutation = 'possible'; },
    row => { row.deploymentReceipts[0].diagnostics = []; },
    row => { row.deploymentPlans[0].effects[1].destination = directory; },
    row => { row.deploymentReceipts[0].effects[1].status = 'skipped'; },
  ]) {
    const altered = structuredClone(target);
    change(altered);
    assert.equal(matches(altered), false);
  }
});

// Test Value Gate: the component removal harness must launch the Copilot npm
// entry through Windows Job and read a fresh inventory in both directories.
test('reads retained Copilot components through the isolated client launcher', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-copilot-removal-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { ctx, pluginId, result, receipt, target } = removalFixture('copilot', 'project', { root });
  const directory = path.join(root, 'marketplace', ctx.pluginName);
  const component = path.join(directory, 'component.md');
  const content = 'Retained component.\n';
  await fs.mkdir(ctx.project);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(component, content);
  receipt.after.nativeIdentity.sourceLocation = directory;
  target.deploymentObservations = [{ after: receipt.after }];
  Object.assign(result.data, { requirements: { roots: [] }, remainingTargets: [] });
  result.diagnostics = [];

  const clientBin = path.join(root, 'npm prefix');
  const packageRoot = path.join(clientBin, 'node_modules', ...clients.copilot.package.split('/'));
  const entry = path.join(packageRoot, 'cli.js');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: clients.copilot.package, bin: { copilot: 'cli.js' } }));
  const disabled = [{ name: ctx.pluginName, version: '0.1.1', enabled: false }];
  await fs.writeFile(entry, ['#!/usr/bin/env node',
    "require('node:assert/strict').deepEqual(process.argv.slice(2), ['plugin', 'list', '--json']);",
    "const directory = require('node:path').basename(process.cwd());",
    "if (!['project', 'neutral-removal'].includes(directory)) process.exit(2);",
    `console.log(JSON.stringify(directory === 'project' ? ${JSON.stringify(disabled)} : []));`,
  ].join('\n'), { mode: 0o755 });
  const env = await prepareEnvironment(root);
  await preparePublicClientPath({ ...ctx, root, env, clientBin, launcher: { executable: process.execPath, prefix: [entry] } });
  const report = { removals: [], updated: { id: 'another-fixture' } };
  await verifyFixtureRemoval({ ...ctx, root, env, result: async () => ({ exitCode: 0, value: result }) }, report,
    { command: 'plugin.status', data: settledStatus([target]) },
    { id: pluginId, installed: [{ path: path.relative(root, component), kind: 'agent',
      sha256: createHash('sha256').update(content).digest('hex') }] }, new Set(), []);
  assert.deepEqual(report.removals[0].activeAfter, {
    target: { level: 'native-management-state', active: false, present: true, version: '0.1.1' },
    neutral: { level: 'native-management-state', active: false, present: false },
  });
});

// Test Value Gate: verifyBatchFixtureRemoval must check exclusive batch removal,
// foreignControls, root subsets, and unexpected survivors without needing retained CLIs.
test('verifies exclusive batch removal, foreignControls, and survivor rejection in verifyBatchFixtureRemoval', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-batch-removal-exclusive-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const emptyReport = { removals: [] };
  await verifyBatchFixtureRemoval({ platform: 'codex', scope: 'project', root, result: async () => assert.fail('empty batch must be no-op') },
    emptyReport, {}, [], new Set(), new Set());
  assert.deepEqual(emptyReport.removals, []);

  const alphaDir = path.join(root, 'marketplace', 'alpha');
  const alphaSkill = path.join(alphaDir, 'skills', 'alpha', 'SKILL.md');
  const alphaAgent = path.join(root, 'project', '.codex', 'agents', 'aw-matrix-alpha-sample-agent.toml');
  const betaDir = path.join(root, 'marketplace', 'beta');
  const betaSkill = path.join(betaDir, 'skills', 'beta', 'SKILL.md');
  await fs.mkdir(path.dirname(alphaSkill), { recursive: true });
  await fs.mkdir(path.dirname(alphaAgent), { recursive: true });
  await fs.mkdir(path.dirname(betaSkill), { recursive: true });
  await fs.writeFile(alphaSkill, 'alpha-bytes\n');
  await fs.writeFile(alphaAgent, 'alpha-agent-bytes\n');
  await fs.writeFile(betaSkill, 'beta-bytes\n');

  const priorTarget = (id, dir) => ({
    pluginId: id, target: 'codex', scope: 'project', blockerCodes: [],
    deploymentObservations: [{ after: { physicalKey: `${id}-pk`, package: 'present', ownership: 'aw',
      nativeIdentity: { packageId: id.split('/')[1], sourceLocation: dir } } }],
  });
  const observed = { command: 'plugin.status', data: settledStatus([priorTarget('matrix/alpha', alphaDir), priorTarget('matrix/beta', betaDir)]) };
  const fixtures = [
    { id: 'matrix/alpha', installed: [
      { path: path.relative(root, alphaSkill), kind: 'skill', sha256: createHash('sha256').update('alpha-bytes\n').digest('hex') },
      { path: path.relative(root, alphaAgent), kind: 'agent', sha256: createHash('sha256').update('alpha-agent-bytes\n').digest('hex') },
    ] },
    { id: 'matrix/beta', installed: [
      { path: path.relative(root, betaSkill), kind: 'skill', sha256: createHash('sha256').update('beta-bytes\n').digest('hex') },
    ] },
  ];
  const calls = [];
  const controls = new Set();
  const report = { removals: [], updated: { id: 'another-fixture' } };
  const ctx = { platform: 'codex', scope: 'project', root, project: path.join(root, 'project'), env: {}, async result(args) {
    calls.push(args);
    await fs.rm(alphaDir, { recursive: true, force: true });
    await fs.rm(alphaAgent, { force: true });
    await fs.rm(betaDir, { recursive: true, force: true });
    return { exitCode: 0, value: {
      status: 'success', diagnostics: [],
      data: {
        requirements: { roots: ['matrix/survivor'] }, remainingTargets: [],
        nodeResults: ['matrix/alpha', 'matrix/beta'].map(pluginId => ({
          pluginId, target: 'codex', scope: 'project', execution: 'applied', blockerCodes: [],
          deploymentPlans: [], deploymentReceipts: [{ after: { package: 'absent', registration: 'absent', ownership: 'none' } }],
        })),
      },
    } };
  } };
  await verifyBatchFixtureRemoval(ctx, report, observed, fixtures, controls, new Set(['matrix/survivor']));
  assert.deepEqual(calls, [['plugin', 'remove', 'matrix/alpha', 'matrix/beta', '--scope', 'project', '--yes']]);
  assert.equal(report.removals.length, 2);
  assert.deepEqual(report.removals.map(row => row.files.map(file => file.observed)), [['absent', 'absent'], ['absent']]);
  assert.match(report.removals[0].packageBefore.digest, /^sha256:[a-f0-9]{64}$/u);
  assert.deepEqual(report.removals[1].foreignControls, [
    'marketplace/unmanaged-matrix-control.txt',
    'project/.codex/agents/unmanaged-matrix-control.txt',
  ]);
  for (const control of controls) assert.equal(await fs.readFile(control, 'utf8'), 'Owned independently of AW.\n');

  await fs.mkdir(path.dirname(betaSkill), { recursive: true });
  await fs.writeFile(betaSkill, 'unexpected-survivor\n');
  await assert.rejects(verifyBatchFixtureRemoval({ ...ctx, async result() {
    await fs.rm(alphaDir, { recursive: true, force: true });
    await fs.rm(alphaAgent, { force: true });
    return { exitCode: 0, value: {
      status: 'success', diagnostics: [],
      data: {
        requirements: { roots: ['matrix/survivor'] }, remainingTargets: [],
        nodeResults: ['matrix/alpha', 'matrix/beta'].map(pluginId => ({
          pluginId, target: 'codex', scope: 'project', execution: 'applied', blockerCodes: [],
          deploymentPlans: [], deploymentReceipts: [{ after: { package: 'absent', registration: 'absent', ownership: 'none' } }],
        })),
      },
    } };
  } }, { removals: [], updated: { id: 'another-fixture' } }, { command: 'plugin.status', data: settledStatus(
    ['matrix/alpha', 'matrix/beta'].map(pluginId => ({ pluginId, target: 'codex', scope: 'project' }))) }, fixtures, controls, new Set(['matrix/survivor'])), /unexpected surviving file/u);

  await fs.writeFile(path.join(root, 'marketplace', 'unmanaged-matrix-control.txt'), 'tampered');
  await assert.rejects(verifyBatchFixtureRemoval(ctx, { removals: [], updated: { id: 'another-fixture' } },
    { command: 'plugin.status', data: settledStatus(
      ['matrix/alpha', 'matrix/beta'].map(pluginId => ({ pluginId, target: 'codex', scope: 'project' }))) }, fixtures, controls, new Set(['matrix/survivor'])), /Owned independently of AW/u);
});

// Test Value Gate: verifyBatchFixtureRemoval must also verify confirmedSharedRetention,
// retained file SHA-256 digests, native disabled state, and foreignControls across a batch.
test('verifies confirmedSharedRetention, retained file SHA-256, and foreignControls in verifyBatchFixtureRemoval', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-batch-removal-retained-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const retained = removalFixture('copilot', 'project', { root, pluginName: 'aw-retained-batch' });
  const retainedDir = path.join(root, 'marketplace', retained.ctx.pluginName);
  const retainedComponent = path.join(retainedDir, 'component.md');
  const retainedContent = 'Retained batch component.\n';
  const retainedSha256 = createHash('sha256').update(retainedContent).digest('hex');
  await fs.mkdir(retained.ctx.project);
  await fs.mkdir(retainedDir, { recursive: true });
  await fs.writeFile(retainedComponent, retainedContent);
  retained.receipt.after.nativeIdentity.sourceLocation = retainedDir;
  retained.target.deploymentObservations = [{ after: retained.receipt.after }];
  Object.assign(retained.result.data, { requirements: { roots: [] }, remainingTargets: [] });
  retained.result.diagnostics = [];

  const exclusive = removalFixture('copilot', 'project', { root, pluginName: 'aw-exclusive-batch' });
  const exclusiveDir = path.join(root, 'marketplace', exclusive.ctx.pluginName);
  const exclusiveComponent = path.join(exclusiveDir, 'exclusive.md');
  const exclusiveContent = 'Exclusive batch component.\n';
  await fs.mkdir(exclusiveDir, { recursive: true });
  await fs.writeFile(exclusiveComponent, exclusiveContent);
  exclusive.receipt.after.nativeIdentity.sourceLocation = exclusiveDir;
  exclusive.target.deploymentObservations = [{ after: exclusive.receipt.after }];
  exclusive.plan.sharedReferences = 'none';
  exclusive.plan.effects = [{ id: 'fixture-unregister', kind: 'unregister' }];
  exclusive.receipt.after.package = 'absent';
  exclusive.receipt.after.registration = 'absent';
  exclusive.receipt.after.ownership = 'none';
  exclusive.receipt.effects = [{ id: 'fixture-unregister', status: 'applied', mutation: 'confirmed', diagnostics: [] }];
  exclusive.receipt.diagnostics = [];

  const clientBin = path.join(root, 'npm prefix');
  const packageRoot = path.join(clientBin, 'node_modules', ...clients.copilot.package.split('/'));
  const entry = path.join(packageRoot, 'cli.js');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: clients.copilot.package, bin: { copilot: 'cli.js' } }));
  const disabled = [{ name: retained.ctx.pluginName, version: '0.1.1', enabled: false }];
  await fs.writeFile(entry, ['#!/usr/bin/env node',
    "require('node:assert/strict').deepEqual(process.argv.slice(2), ['plugin', 'list', '--json']);",
    "const directory = require('node:path').basename(process.cwd());",
    "if (!['project', 'neutral-removal'].includes(directory)) process.exit(2);",
    `console.log(JSON.stringify(directory === 'project' ? ${JSON.stringify(disabled)} : []));`,
  ].join('\n'), { mode: 0o755 });
  const env = await prepareEnvironment(root);
  await preparePublicClientPath({ ...retained.ctx, root, env, clientBin, launcher: { executable: process.execPath, prefix: [entry] } });

  const combinedResult = {
    command: 'plugin.remove', status: 'success', diagnostics: [],
    data: {
      requirements: { roots: [] }, remainingTargets: [],
      nodeResults: [retained.target, exclusive.target],
    },
  };
  const observed = { command: 'plugin.status', data: settledStatus([
    { ...retained.target, deploymentObservations: [{ after: retained.receipt.after }] },
    { ...exclusive.target, deploymentObservations: [{ after: { ...retained.receipt.after, ownership: 'aw', package: 'present', registration: 'present' } }] },
  ]) };
  const fixtures = [
    { id: retained.pluginId, installed: [{ path: path.relative(root, retainedComponent), kind: 'agent', sha256: retainedSha256 }] },
    { id: exclusive.pluginId, installed: [{ path: path.relative(root, exclusiveComponent), kind: 'agent', sha256: createHash('sha256').update(exclusiveContent).digest('hex') }] },
  ];
  const calls = [];
  const controls = new Set();
  const report = { removals: [], updated: { id: 'another-fixture' } };
  await verifyBatchFixtureRemoval({ ...retained.ctx, root, env, async result(args) {
    calls.push(args);
    await fs.rm(exclusiveDir, { recursive: true, force: true });
    return { exitCode: 0, value: combinedResult };
  } }, report, observed, fixtures, controls, new Set());

  assert.deepEqual(calls, [['plugin', 'remove', retained.pluginId, exclusive.pluginId, '--scope', 'project', '--yes']]);
  assert.equal(report.removals.length, 2);
  assert.deepEqual(report.removals[0].files, [{
    path: path.relative(root, retainedComponent), kind: 'agent', observed: 'present', sha256: retainedSha256,
  }]);
  assert.equal(report.removals[0].retainedPackageDigest, report.removals[0].packageBefore.digest);
  assert.deepEqual(report.removals[0].activeAfter, {
    target: { level: 'native-management-state', active: false, present: true, version: '0.1.1' },
    neutral: { level: 'native-management-state', active: false, present: false },
  });
  assert.deepEqual(report.removals[1].files, [{
    path: path.relative(root, exclusiveComponent), kind: 'agent', observed: 'absent',
  }]);
  assert.deepEqual(report.removals[0].foreignControls, ['marketplace/unmanaged-matrix-control.txt']);
  for (const control of controls) assert.equal(await fs.readFile(control, 'utf8'), 'Owned independently of AW.\n');
});

// Retained component SHA-256 verification inside verifyBatchFixtureRemoval must fail
// immediately when bytes drift after removal.
test('rejects retained byte drift inside verifyBatchFixtureRemoval', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-batch-removal-drift-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const retained = removalFixture('copilot', 'project', { root, pluginName: 'aw-retained-drift' });
  const retainedDir = path.join(root, 'marketplace', retained.ctx.pluginName);
  const retainedComponent = path.join(retainedDir, 'component.md');
  const originalContent = 'Retained drift fixture.\n';
  await fs.mkdir(retainedDir, { recursive: true });
  await fs.writeFile(retainedComponent, originalContent);
  retained.receipt.after.nativeIdentity.sourceLocation = retainedDir;
  Object.assign(retained.result.data, { requirements: { roots: [] }, remainingTargets: [] });
  retained.result.diagnostics = [];
  await assert.rejects(verifyBatchFixtureRemoval({
    ...retained.ctx, root, env: {},
    async result() {
      await fs.writeFile(retainedComponent, 'Tampered retained bytes.\n');
      return { exitCode: 0, value: retained.result };
    },
  }, { removals: [], updated: { id: 'another-fixture' } }, {
    command: 'plugin.status', data: settledStatus([{ ...retained.target, deploymentObservations: [{ after: retained.receipt.after }] }]),
  }, [{
    id: retained.pluginId,
    installed: [{ path: path.relative(root, retainedComponent), kind: 'agent', sha256: createHash('sha256').update(originalContent).digest('hex') }],
  }], new Set(), new Set()), /retained component bytes changed/u);
});

test('rejects retained registrations without the successful shared removal boundary', async (t) => {
  const changes = [
    ['foreign package', ({ receipt }) => { receipt.after.ownership = 'foreign'; }],
    ['unconfirmed deactivation', ({ receipt }) => { receipt.effects[0].mutation = 'possible'; }],
    ['another activation', ({ receipt }) => { receipt.after.consumers[0].activationKey = 'other-activation'; }],
    ['active receipt', ({ receipt }) => { receipt.after.consumers[0].activation = 'enabled'; }],
    ['unregister effect', ({ plan }) => { plan.effects.push({ id: 'unregister', kind: 'unregister' }); }],
    ['package deletion effect', ({ plan }) => { plan.effects.push({ id: 'remove', kind: 'remove-owned' }); }],
    ['missing retention warning', ({ receipt }) => { receipt.diagnostics = []; }],
    ['another scope', ({ target }) => { target.scope = 'project'; }],
    ['failed command', ({ result }) => { result.status = 'partial'; }],
  ];
  for (const [name, change] of changes) await t.test(name, async () => {
    const fixture = removalFixture();
    change(fixture);
    await assert.rejects(readPublicRemovedNativeScope(fixture.ctx, 3, fixture.result, fixture.pluginId), { code: 'ERR_ASSERTION' });
  });
});

test('rejects an enabled or stale registration in either fresh scope after shared removal', async (t) => {
  for (const directory of ['project', 'neutral']) for (const state of ['enabled', 'stale']) {
    await t.test(`${directory} ${state}`, async () => {
      const fixture = removalFixture('copilot', 'project');
      const row = fixture.rows.get(fixture.ctx[directory])[0];
      if (state === 'enabled') row.enabled = true;
      else row.version = '0.1.0';
      await assert.rejects(readPublicRemovedNativeScope(fixture.ctx, 3, fixture.result, fixture.pluginId), { code: 'ERR_ASSERTION' });
    });
  }
});

// Test Value Gate: non-role dynamic Catalog plugins omit manifest.skills and
// must verify their rendered Skill outputs instead of failing on static paths.
test('verifies dynamic non-role Catalog plugins without manifest.skills and fails on missing outputs', async (t) => {
  const catalog = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-component-dynamic-catalog-'));
  t.after(() => fs.rm(catalog, { recursive: true, force: true }));
  const roleNames = ['agent-subagent', 'agent-explore', 'agent-advisor'];
  const dynamicSkills = shippedDynamicPlugins['dev-workflow'].skills;
  const entries = [...roleNames, 'dev-workflow'].map((name) => ({
    name, source: name, dependencies: [], version: '0.1.0', artifactDigest: 'fixture-digest',
  }));
  await fs.writeFile(path.join(catalog, 'catalog-manifest.json'), JSON.stringify({ entries }));
  const workflowManifestDir = path.join(catalog, 'dev-workflow', '.agents-plugin');
  await fs.mkdir(workflowManifestDir, { recursive: true });
  await fs.writeFile(path.join(workflowManifestDir, 'plugin.json'), JSON.stringify({
    name: 'dev-workflow',
    scripts: { artifacts: { render: { runner: 'node', path: './scripts/render-artifacts.mjs' } } },
  }));
  for (const skill of dynamicSkills) {
    const dir = path.join(catalog, 'dev-workflow', 'skills', skill);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${skill}\n---\n\n<!-- slot -->\n# ${skill} body\n`);
  }

  const runWithInstalled = async (installedDynamicSkills) => runComponentQualification({
    platform: 'generic', scope: 'project', suite: 'candidate', catalog,
  }, {
    executeCommand: async () => ({ exitCode: 0 }),
    async executeAw(_launcher, args, { env, cwd }) {
      const command = args.slice(0, 2).join('.');
      if (command === 'target.set') return publicResponse(command, { availability: [{ id: 'generic', installations: [] }] });
      if (command === 'source.sync') await fs.writeFile(path.join(env.AW_HOME, 'catalog-state.json'), JSON.stringify({
        sources: { 'qualification-official': { active: { snapshotDigest: 'fixture-snapshot' } } },
      }));
      const targets = entries.map(({ name }) => ({
        pluginId: `qualification-official/${name}`, scope: 'project', target: 'generic',
        execution: 'applied', blockerCodes: [], deploymentReceipts: [], componentGaps: [],
      }));
      if (command === 'plugin.status') {
        return publicResponse(command, settledStatus(targets));
      }
      if (command === 'plugin.install' && args[2] === 'qualification-official/agent-subagent') {
        for (const skill of ['spawn-subagent', 'explore-facts', 'consult-advisor']) {
          const dir = path.join(cwd, '.agents', 'skills', skill);
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(path.join(dir, 'SKILL.md'), skill);
        }
      }
      if (command === 'plugin.install' && args[2] === 'qualification-official/dev-workflow') {
        for (const skill of installedDynamicSkills) {
          const dir = path.join(cwd, '.agents', 'skills', skill);
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(path.join(dir, 'SKILL.md'), `# ${skill} body\n`);
        }
      }
      return publicResponse(command, { nodeResults: targets });
    },
  });

  const passed = await runWithInstalled(dynamicSkills);
  assert.equal(passed.status, 'passed', passed.reason);
  assert.deepEqual(passed.catalog.plugins['dev-workflow'].skills.map((item) => item.name), dynamicSkills);

  const missingOne = await runWithInstalled(dynamicSkills.slice(1));
  assert.equal(missingOne.status, 'failed');
  assert.match(missingOne.reason, /Shipped plugin installation failed: dev-workflow/u);
});

// Test Value Gate: static-with-fragments Catalog plugins (like agent-orchestrate) must verify
// the exact rendered fragment body against the provider oracle and reject empty or wrong slots.
test('verifies static fragment-backed Catalog plugins and rejects empty or wrong fragment substitutions', async (t) => {
  const catalog = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-component-fragment-catalog-'));
  t.after(() => fs.rm(catalog, { recursive: true, force: true }));
  const roleNames = ['agent-subagent', 'agent-explore', 'agent-advisor'];
  const orchestrateSkills = shippedDynamicPlugins['agent-orchestrate'].skills;
  const entries = [...roleNames, 'agent-orchestrate'].map((name) => ({
    name, source: name, dependencies: name === 'agent-orchestrate' ? ['agent-subagent'] : [], version: '0.1.0', artifactDigest: 'fixture-digest',
  }));
  await fs.writeFile(path.join(catalog, 'catalog-manifest.json'), JSON.stringify({ entries }));

  // Minimal fragment provider fixture inside agent-subagent
  const subagentManifestDir = path.join(catalog, 'agent-subagent', '.agents-plugin');
  await fs.mkdir(subagentManifestDir, { recursive: true });
  await fs.writeFile(path.join(subagentManifestDir, 'plugin.json'), JSON.stringify({
    name: 'agent-subagent',
    version: '0.1.0',
    scripts: { fragments: { render: { runner: 'node', path: './scripts/render-fragments.mjs' } } },
  }));
  const subagentScriptsDir = path.join(catalog, 'agent-subagent', 'scripts');
  await fs.mkdir(subagentScriptsDir, { recursive: true });
  await fs.writeFile(path.join(subagentScriptsDir, 'render-fragments.mjs'), [
    'const chunks = [];',
    'for await (const c of process.stdin) chunks.push(c);',
    'const req = JSON.parse(Buffer.concat(chunks).toString("utf8"));',
    'const fragments = Object.fromEntries(req.requests.map((item) => [item.id, { text: `EXPECTED_FRAGMENT(${item.id}:${req.platform})` }]));',
    'process.stdout.write(JSON.stringify({ schemaVersion: 1, fragments }) + "\\n");',
  ].join('\n'));

  // Static-with-fragments plugin fixture (agent-orchestrate)
  const orchestrateManifestDir = path.join(catalog, 'agent-orchestrate', '.agents-plugin');
  await fs.mkdir(orchestrateManifestDir, { recursive: true });
  await fs.writeFile(path.join(orchestrateManifestDir, 'plugin.json'), JSON.stringify({
    name: 'agent-orchestrate',
    version: '0.1.0',
    skills: './skills',
    fragments: {
      'swarm-workers': { plugin: 'agent-subagent', provider: 'candidate-pool', configKeys: ['swarmPool'] },
    },
  }));
  for (const skill of orchestrateSkills) {
    const dir = path.join(catalog, 'agent-orchestrate', 'skills', skill);
    await fs.mkdir(dir, { recursive: true });
    const body = skill === 'orchestrate-swarm'
      ? 'Before slot.\n\n{{aw.fragment:swarm-workers}}\n\nAfter slot.\n'
      : `# ${skill} body\n`;
    await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${skill}\ndescription: ${skill}\n---\n\n${body}`);
  }

  const runWithSwarmReplacement = async (replacement) => runComponentQualification({
    platform: 'generic', scope: 'project', suite: 'candidate', catalog,
  }, {
    executeCommand: async () => ({ exitCode: 0 }),
    async executeAw(_launcher, args, { env, cwd }) {
      const command = args.slice(0, 2).join('.');
      if (command === 'target.set') return publicResponse(command, { availability: [{ id: 'generic', installations: [] }] });
      if (command === 'source.sync') await fs.writeFile(path.join(env.AW_HOME, 'catalog-state.json'), JSON.stringify({
        sources: { 'qualification-official': { active: { snapshotDigest: 'fixture-snapshot' } } },
      }));
      const targets = entries.map(({ name }) => ({
        pluginId: `qualification-official/${name}`, scope: 'project', target: 'generic',
        execution: 'applied', blockerCodes: [], deploymentReceipts: [], componentGaps: [],
      }));
      if (command === 'plugin.status') return publicResponse(command, settledStatus(targets));
      if (command === 'plugin.install' && args[2] === 'qualification-official/agent-subagent') {
        for (const skill of ['spawn-subagent', 'explore-facts', 'consult-advisor']) {
          const dir = path.join(cwd, '.agents', 'skills', skill);
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(path.join(dir, 'SKILL.md'), skill);
        }
      }
      if (command === 'plugin.install' && args[2] === 'qualification-official/agent-orchestrate') {
        for (const skill of orchestrateSkills) {
          const dir = path.join(cwd, '.agents', 'skills', skill);
          await fs.mkdir(dir, { recursive: true });
          const body = skill === 'orchestrate-swarm'
            ? `Before slot.\n\n${replacement}\n\nAfter slot.\n`
            : `# ${skill} body\n`;
          await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${skill}\ndescription: ${skill}\n---\n\n${body}`);
        }
      }
      return publicResponse(command, { nodeResults: targets });
    },
  });

  const exact = await runWithSwarmReplacement('EXPECTED_FRAGMENT(swarm-workers:generic)');
  assert.equal(exact.status, 'passed', exact.reason);

  const emptySlot = await runWithSwarmReplacement('');
  assert.equal(emptySlot.status, 'failed');
  assert.match(emptySlot.reason, /Shipped plugin installation failed: agent-orchestrate/u);

  const wrongSlot = await runWithSwarmReplacement('UNRELATED_TEXT');
  assert.equal(wrongSlot.status, 'failed');
  assert.match(wrongSlot.reason, /Shipped plugin installation failed: agent-orchestrate/u);
});
