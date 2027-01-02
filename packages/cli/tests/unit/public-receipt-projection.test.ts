import { describe, expect, it } from 'vitest';
import { projectReceipt } from '../../src/output/receipt-projection.js';
import { commandResult, publicExitCode } from '../../src/output/public-result.js';
import { renderPublicResult } from '../../src/output/render/views/index.js';
import { publicDiagnostic } from '../../src/commands/public-lifecycle-result.js';
import { configRecoveryActions, deriveReceiptRecoveryFrontier, deriveRecoveryFrontier, inventoryRecoveryActions, projectPublicNextAction } from '../../src/lifecycle/recovery-advisor.js';
import { countStatusRoots, countStatusTargets, projectRootTarget } from '../../src/lifecycle/status-evaluator.js';
import type { RecoveryReceipt, RecoveryTarget } from '../../src/recovery/receipt.js';
import type { CatalogPublicationFailureOutcome } from '../../src/commands/catalog-publish.js';

describe('public domain result projection', () => {
  it.each([[2, 3, ':2:3'], [2, undefined, ':2'], [0, 3, ''], [2, Number.MAX_SAFE_INTEGER + 1, ':2']] as const)(
    'publishes only safe host locations and one confirmed recovery for %s/%s', (line, column, suffix) => {
      const path = '/work/.codex/config.toml';
      const issue = { code: 'hostConfigInvalid', message: 'private-value', subject: { target: 'codex', scope: 'project' as const },
        detail: { reasonCode: 'hostConfigSyntaxInvalid', path, format: 'toml' as const, line, column } };
      const diagnostic = publicDiagnostic(issue, { pluginId: 'team/one' });
      expect(diagnostic.subject).toEqual(issue.subject);
      expect(diagnostic.detail).toEqual({ reasonCode: issue.detail.reasonCode, path, format: 'toml',
        ...(suffix ? { line: 2 } : {}), ...(suffix === ':2:3' ? { column: 3 } : {}) });
      const nextActions = projectPublicNextAction(deriveRecoveryFrontier({ diagnostics: ['one', 'two'].map(pluginId =>
        ({ ...issue, subject: { ...issue.subject, pluginId } })) }));
      expect(nextActions).toEqual([
        expect.objectContaining({ kind: 'command', argv: ['aw', 'target', 'recover-config', 'codex', '--scope', 'project', '--apply'],
          requiresConfirmation: true }),
        expect.objectContaining({ kind: 'manual', message: expect.stringContaining(path + suffix) }),
      ]);
      const output = renderPublicResult(commandResult('plugin.status', {}, { status: 'blocked', diagnostics: [diagnostic], nextActions }));
      expect(output).toContain('aw plugin status --context project.');
      expect(output).toContain('Location: ' + path + suffix + '\n');
      expect(output).not.toMatch(/private-value|scan location/u);
    });

  it('offers an executable confirmation retry for a reclaimable cache preview', () => {
    const result = projectReceipt('cache.prune', {
      ok: true, dryRun: true, entries: [{ status: 'reclaimable' }], deleted: [],
    }, { retryInvocation: { positionals: [], options: {}, explicitJson: true } });
    expect(publicExitCode(result)).toBe(0);
    expect(result.data).toMatchObject({ dryRun: true });
    expect(result.nextActions).toEqual([{
      kind: 'command', argv: ['aw', 'cache', 'prune', '--json'],
      reason: expect.stringContaining('--yes'), requiresConfirmation: true,
    }]);
  });

  it('retains prerequisite actions when confirmation and a source blocker coexist', () => {
    const result = projectReceipt('source.sync', {
      ok: false, sourceId: 'team', errors: [
        { code: 'confirmationRequired', message: 'Confirmation is required.' },
        { code: 'catalogSourceUnavailable', message: 'The source is unavailable.' },
      ],
    }, { retryInvocation: { positionals: ['team'], options: { replaceDamaged: true }, explicitJson: false } });
    expect(publicExitCode(result)).toBe(3);
    expect(result.nextActions[0]).toMatchObject({ kind: 'command', argv: ['aw', 'source', 'sync', 'team'] });
    expect(result.nextActions).not.toContainEqual(expect.objectContaining({
      argv: ['aw', 'source', 'sync', 'team', '--replace-damaged'],
    }));
  });

  it('publishes the editable configuration schema with composite suggestions and sibling clears', () => {
    const suggestions = { provider: 'profiles', hint: 'fast', title: 'Model', description: 'Select a model', targets: ['model'], dependsOn: ['executor'] };
    const profile = { type: 'object', platformOnly: true, suggestions, properties: {
      executor: { type: 'string', clearsOnChange: ['model'] }, model: { type: 'string' },
    } };
    const result = projectReceipt('plugin.config.schema', { ok: true, fields: {
      profile: { ...profile, suggestions: { ...suggestions, internal: 'private' } },
    } });
    expect(result.data.fields).toEqual({ profile });
  });

  // Test Value Gate: field names survive the public JSON/text boundary but unsafe values never do.
  it('carries only safe sorted configuration field keys and an exact target recovery action', () => {
    const diagnostic = publicDiagnostic({ code: 'requiredConfigMissing', message: 'Required configuration is missing.',
      subject: { pluginId: 'team/demo', target: 'antigravity', scope: 'user' },
      detail: { reasonCode: 'missingRequired', fieldKeys: ['zeta', 'alpha', 'zeta', 'token=private-secret', 'line\nbreak'] } });
    expect(diagnostic.detail).toEqual({ reasonCode: 'missingRequired', fieldKeys: ['alpha', 'zeta'] });
    const result = commandResult('plugin.status', {}, { status: 'blocked', diagnostics: [diagnostic], nextActions: configRecoveryActions([diagnostic]) });
    expect(publicExitCode(result)).toBe(3);
    const output = renderPublicResult(result);
    expect(output).toContain('Config fields: alpha, zeta');
    expect(output).toContain('[requiredConfigMissing] team/demo · antigravity/user');
    expect(output).toContain("aw plugin config set team/demo alpha --platform antigravity --value-json '...'");
    expect(JSON.stringify(result)).not.toContain('private-secret');
    const targetReceipt = projectReceipt('target.set', { ok: false, scope: 'user', errors: [diagnostic] });
    expect(targetReceipt.diagnostics).toContainEqual(diagnostic);
    expect(targetReceipt.nextActions).toContainEqual(expect.objectContaining({ kind: 'manual', message: expect.stringContaining('--platform antigravity') }));
  });

  it('shows the known request and reviewed effects when standalone config apply is interrupted', () => {
    const request = { ok: false, overallState: 'failed', configWrite: 'notStarted',
      plugin: 'consumer', context: { context: 'project', projectRoot: '/work/project' }, confirmation: null,
      errors: [{ code: 'operationInterrupted', message: 'The operation was interrupted.' }] };
    const waiting = renderPublicResult(projectReceipt('plugin.config.apply', request)).split('\n');
    expect(waiting).toEqual(expect.arrayContaining([
      expect.stringMatching(/^Plugin\s+consumer$/u), expect.stringMatching(/^Context\s+project$/u),
      expect.stringMatching(/^Project\s+\/work\/project$/u), 'Confirmation: not prepared',
    ]));
    expect(waiting).not.toContain('Confirmation');
    expect(waiting.join('\n')).not.toContain('team/consumer');

    const resolved = { ...request, pluginId: 'team/consumer', sourceId: 'team' };
    const preparing = renderPublicResult(projectReceipt('plugin.config.apply', resolved)).split('\n');
    expect(preparing).toEqual(expect.arrayContaining([
      expect.stringMatching(/^Plugin\s+team\/consumer$/u), expect.stringMatching(/^Context\s+project$/u),
      'Confirmation: not prepared',
    ]));
    expect(preparing.some((line) => /^Plugin\s+consumer$/u.test(line))).toBe(false);

    const effects = ['provider', 'consumer'].map((name) => ({ code: 'replaceSharedOutput', message: 'Replace the selected shared output.',
      subject: { pluginId: `team/${name}`, target: 'codex', scope: 'user' }, impact: 'selected-scope' }));
    const executing = renderPublicResult(projectReceipt('plugin.config.apply', {
      ...resolved, confirmation: { required: true, provided: true, effects },
    })).split('\n');
    expect(executing).toEqual(expect.arrayContaining(['Confirmation', '  Confirmed with --yes.']));
    expect(executing.join('\n')).toContain('  [selected-scope] team/provider · codex/user\n    Replace the selected shared output.');
    expect(executing.join('\n')).toContain('  [selected-scope] team/consumer · codex/user\n    Replace the selected shared output.');
    expect(executing).not.toContain('Confirmation: not prepared');
  });

  it('identifies each plugin and command package on a shared config apply location', () => {
    const target = (pluginName: string) => ({ pluginId: `team/${pluginName}`, pluginName, platform: 'codex', scope: 'user' });
    const node = (name: string, execution: string, blockerCodes: string[] = []) => ({
      providerKey: `codex:user:team/${name}`, pluginId: `team/${name}`, target: 'codex', scope: 'user',
      postAssessment: null, delivery: null, requiredBy: [], execution, blockerCodes,
    });
    const result = projectReceipt('plugin.config.apply', {
      ok: false, overallState: 'partial', configWrite: 'notStarted',
      apply: {
        state: 'partial',
        targetResults: [
          { target: target('provider'), action: 'refresh', state: 'completed' },
          { target: target('consumer'), action: 'refresh', state: 'failed', partialDelivery: true, errorCode: 'platformComponentsUnmet' },
          { target: target('later'), action: 'refresh', state: 'skipped', errorCode: 'dependencyFailed' },
        ],
        nodeResults: [
          node('provider', 'applied'),
          { ...node('consumer', 'partial', ['platformComponentsUnmet']), partialDelivery: true },
          node('later', 'not-run', ['dependencyFailed']),
        ],
        rootResults: [],
        commandResults: [{
          producer: { sourceId: 'team', pluginName: 'consumer' }, packageId: `pkg_${'1'.repeat(64)}`,
          selector: 'team/consumer', action: 'unchanged', availability: 'unavailable', subcommands: [], hasFallback: false,
          state: 'failed', recoveryActions: [],
          errors: [{ code: 'processCleanupUnconfirmed', message: 'Process cleanup could not be confirmed.' }],
        }, {
          producer: { sourceId: 'team', pluginName: 'provider' }, packageId: `pkg_${'2'.repeat(64)}`,
          selector: 'team/provider', action: 'updated', availability: 'ready', subcommands: ['publish'], hasFallback: false,
          invocationSelectors: ['team/provider/codex', 'team/provider/claude'],
          state: 'completed', recoveryActions: [], errors: [],
        }],
      },
    });
    const text = renderPublicResult(result);
    expect(text.split('\n')).toEqual(expect.arrayContaining([
      expect.stringMatching(/^team\/provider\s+codex\s+user\s+✓ Applied\s+/u),
      expect.stringMatching(/^team\/consumer\s+codex\s+user\s+Partial \(some outputs verified\)/u),
      expect.stringMatching(/^team\/later\s+codex\s+user\s+· not-run/u),
      expect.stringMatching(/^team\/consumer\s+unchanged\s+unavailable\s+failed$/u),
      expect.stringMatching(/^team\/provider\s+updated\s+ready\s+completed$/u),
      '    aw command run team/provider/codex -- publish',
      '    aw command run team/provider/claude -- publish',
    ]));
    expect(text).toContain('  • team/consumer\n    Blockers: processCleanupUnconfirmed');
  });

  it('shows each nested status target and marks only the scope with a confirmed disablement', () => {
    const pluginId = 'team/demo';
    const base = { pluginId, delivery: null, execution: 'not-run', observation: 'verified', blockers: [], requiredBy: [] } satisfies Pick<RecoveryTarget, 'pluginId' | 'delivery' | 'execution' | 'observation' | 'blockers' | 'requiredBy'>;
    const targetResults = ([
      { ...base, agent: 'codex', scope: 'user', content: 'satisfied' },
      { ...base, agent: 'codex', scope: 'project', content: 'satisfied', reasons: [{ code: 'nativeActivationDisabled', message: 'The plugin is disabled.' }] },
      { ...base, agent: 'claude', scope: 'project', content: 'satisfied', expectedVersion: '2.0.0', installedVersion: '1.0.0' },
    ] satisfies RecoveryTarget[]).map((target) => projectRootTarget(target));
    const result = commandResult('plugin.status', { schemaVersion: 3, inventory: [{ pluginId, targetResults }],
      targetCounts: countStatusTargets(targetResults), rootCounts: countStatusRoots(targetResults),
      extraObserved: [{ pluginId: 'team/residual', scope: 'user', target: 'codex', content: 'satisfied' }],
    });
    const output = renderPublicResult(result);
    expect(output.split('\n')).toEqual(expect.arrayContaining([
      expect.stringMatching(/team\/demo\s+codex\s+user\s+✓ Ready/u),
      expect.stringMatching(/team\/demo\s+codex\s+project\s+○ Disabled/u),
      expect.stringMatching(/team\/demo\s+claude\s+project\s+• Update available/u),
      expect.stringMatching(/Targets\s+1 ready · 1 update available · 1 action required \(3 total\)/u),
      expect.stringMatching(/Roots\s+1 ready · 1 action required \(2 total\)/u),
    ]));
    expect(output.split('Extra Observed')[1]).toContain('team/residual');
  });

  it('prints the reviewed scope, old and new versions, and local consumers of a cross-scope upgrade', () => {
    const result = commandResult('plugin.sync', { schemaVersion: 3, confirmation: { required: true, provided: false, effects: [{
      code: 'crossScopeProviderChange', actionLevel: 'upgrade-outdated', impact: 'user-wide',
      message: 'Upgrade the installed User provider.', subject: { pluginId: 'team/provider', target: 'antigravity', scope: 'user' },
      versionChange: { from: '1.0.0', to: '2.0.0' }, affectedLocalConsumers: ['team/first', 'team/second'],
    }] } }, { status: 'blocked' });
    const output = renderPublicResult(result);
    expect(output).toContain('[user-wide] team/provider · antigravity/user');
    expect(output).toContain('Effect upgrade-outdated');
    expect(output).toContain('Version 1.0.0 → 2.0.0');
    expect(output).toContain('Affected local consumers · team/first, team/second');
  });

  it('shows a checked recovery location and conditional manual steps without exposing raw failure text', () => {
    const diagnostic = publicDiagnostic({ code: 'stateInventoryFailed',
      message: 'Could not read /private/internal-state; token=private-value',
      subject: { pluginId: 'team/demo', target: 'codex', scope: 'user' },
      detail: { reasonCode: 'ownerHeaderPathValidation', path: '/home/example/.codex/agents/aw-demo-review.toml',
        configKey: 'agents.review.config_file' } });
    const result = commandResult('plugin.status', { allSatisfied: null, coverage: { requestComplete: false } },
      { status: 'blocked', diagnostics: [diagnostic], nextActions: inventoryRecoveryActions([diagnostic]) });
    const output = renderPublicResult(result);
    expect(diagnostic.subject).toEqual({ pluginId: 'team/demo', target: 'codex', scope: 'user' });
    expect(output).toContain('/home/example/.codex/agents/aw-demo-review.toml');
    expect(output).toContain('agents.review.config_file');
    expect(output).toContain('Back up');
    expect(output).toContain('only if it still points to this exact item');
    expect(output).toContain('outside the host scan directories');
    expect(output).not.toContain('private-value');
    expect(output).not.toContain('/private/internal-state');
    expect(output).not.toContain('--force');
    expect(publicDiagnostic({ code: 'stateInventoryFailed', message: '',
      detail: { reasonCode: 'ownerHeaderPathValidation', path: '/home/token=private-value/file' } }).detail)
      .toEqual({ reasonCode: 'ownerHeaderPathValidation' });
  });

  function recoveryReceipt(targets: RecoveryTarget[]): RecoveryReceipt {
    return {
      schemaVersion: 1, kind: 'aw-recovery', scope: 'project', command: 'sync', ok: false,
      intent: { state: 'valid', roots: ['team/project'] }, requestedRoots: ['team/project'],
      requestedTargets: targets.filter((target) => target.relation === 'root'),
      selection: { agents: ['antigravity'], origin: 'argument', preferences: '' },
      blockers: [], errors: [], targetResults: targets, remainingTargets: targets, recoveryActions: [],
      declarationChanged: false, preferencesChanged: false, configChanged: false, outputsMayHaveChanged: false,
      reviewedUserRoots: ['team/provider'],
    };
  }

  const projectTarget = (blockers: RecoveryTarget['blockers'] = []): RecoveryTarget => ({
    pluginId: 'team/project', agent: 'antigravity', scope: 'project', delivery: null, relation: 'root',
    execution: 'not-run', observation: 'verified', blockers, requiredBy: [],
  });

  it('puts an affected User provider before the requested Project retry and omits an unsafe provider write', () => {
    const provider: RecoveryTarget = {
      pluginId: 'team/provider', agent: 'antigravity', scope: 'user', delivery: null, relation: 'dependency',
      execution: 'failed', observation: 'verified', requiredBy: ['team/project'],
      contributions: [{ root: 'team/project', scope: 'project', path: ['team/project', 'team/provider'] }],
      blockers: [],
    };
    const receipt = recoveryReceipt([projectTarget(), provider]);
    const actions = projectPublicNextAction(deriveReceiptRecoveryFrontier(receipt));
    expect(actions.map((action) => action.kind === 'command' ? action.argv : action.kind)).toEqual([
      ['aw', 'plugin', 'sync', 'team/provider', '--context', 'user', '--target', 'antigravity'],
      ['aw', 'plugin', 'sync', 'team/project', '--context', 'project', '--target', 'antigravity'],
    ]);
    expect(Object.keys(actions[0]!)).toEqual(['kind', 'argv', 'reason', 'requiresConfirmation']);

    provider.blockers = [{ code: 'foreignOutput', message: 'Raw foreign owner evidence' }];
    const foreign = projectPublicNextAction(deriveReceiptRecoveryFrontier(receipt));
    expect(foreign[0]).toEqual({ kind: 'manual', message: expect.stringContaining('team/provider / antigravity / user') });
    expect(foreign.slice(1)).toEqual([expect.objectContaining({ kind: 'command', argv: expect.arrayContaining(['team/project']) })]);
  });

  it('requires verified exclusive evidence before proposing exact cleanup and a fresh rebuild', () => {
    const blocker = { code: 'exclusiveOwnerEvidenceInvalid', message: 'The output owner marker cannot be read.' };
    const receipt = recoveryReceipt([projectTarget([blocker])]);
    expect(projectPublicNextAction(deriveReceiptRecoveryFrontier(receipt))).toEqual([
      { kind: 'manual', message: expect.stringContaining('verify its owner marker') },
    ]);
    receipt.targetResults[0]!.blockers.push({ ...blocker, detail: { reasonCode: 'forceExclusive', path: '/fixture/plugin-output' } });
    const actions = projectPublicNextAction(deriveReceiptRecoveryFrontier(receipt));
    expect(actions.map((action) => action.kind === 'command' ? action.argv : action.kind)).toEqual([
      ['aw', 'plugin', 'remove', 'team/project', '--only', 'outputs', '--force', '--scope', 'project', '--target', 'antigravity'],
      ['aw', 'plugin', 'sync', 'team/project', '--context', 'project', '--target', 'antigravity', '--rebuild'],
    ]);
  });

  it('reviews a verified exclusive User provider rebuild before retrying its Project consumer', () => {
    const provider: RecoveryTarget = {
      pluginId: 'team/provider', agent: 'antigravity', scope: 'user', delivery: null, relation: 'dependency',
      execution: 'not-run', observation: 'verified', requiredBy: ['team/project'],
      contributions: [{ root: 'team/project', scope: 'project', path: ['team/project', 'team/provider'] }],
      blockers: [{ code: 'exclusiveOwnerEvidenceInvalid', message: 'An exclusive output needs a new owner marker.',
        detail: { reasonCode: 'forceExclusive', path: '/fixture/provider-output' } }],
    };
    const recovery = projectPublicNextAction(deriveReceiptRecoveryFrontier(recoveryReceipt([projectTarget(), provider])));
    expect(recovery.map((action) => action.kind === 'command' ? action.argv : action.kind)).toEqual([
      ['aw', 'plugin', 'remove', 'team/provider', '--only', 'outputs', '--force', '--scope', 'user', '--target', 'antigravity'],
      ['aw', 'plugin', 'sync', 'team/provider', '--context', 'user', '--target', 'antigravity', '--rebuild'],
      ['aw', 'plugin', 'sync', 'team/project', '--context', 'project', '--target', 'antigravity'],
    ]);
  });

  it('does not propose an unchanged failed invocation and deduplicates source recovery first', () => {
    const receipt = recoveryReceipt([projectTarget([{ code: 'providerPostcheckFailed', message: 'Postcheck failed.' }])]);
    const attemptedArgv = ['plugin', 'sync', '--target', 'antigravity', 'team/project', '--context=project', '--yes', '--json'];
    expect(projectPublicNextAction(deriveReceiptRecoveryFrontier(receipt, { attemptedArgv }))).toEqual([
      { kind: 'manual', message: expect.stringContaining('prepare a fresh Review') },
    ]);
    const issue = { code: 'sourceRefreshFailed', message: 'The source refresh failed.', subject: { sourceId: 'team' } };
    const recovery = projectPublicNextAction(deriveReceiptRecoveryFrontier(receipt, { attemptedArgv, diagnostics: [issue, issue] }));
    expect(recovery.map((action) => action.kind === 'command' ? action.argv : action.kind)).toEqual([
      ['aw', 'source', 'sync', 'team'],
      ['aw', 'plugin', 'sync', 'team/project', '--context', 'project', '--target', 'antigravity'],
    ]);
  });

  it('retains self-check observations and requirement derivation facts', () => {
    const observations = [{ code: 'aw-command-detected', blocking: false, path: 'SKILL.md', provenance: 'shell-fence', command: 'aw dev review inspect', capability: 'aw.review-inspection.v3', message: 'Detected an AW command.', backend: { secret: 'hidden' } }];
    const result = projectReceipt('self.check', { ok: false, awVersion: '1', coreVersion: '1', source: { kind: 'manifest', path: '/workspace/plugin.json' }, plugin: { name: 'demo', version: '1.0.0' }, requiredCapabilities: ['future'], missingCapabilities: ['future'], capabilitySetDigest: 'digest', observations });
    expect(result.data).toMatchObject({ missingCapabilities: ['future'], observations: [{ path: 'SKILL.md', capability: 'aw.review-inspection.v3' }] });
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'awCapabilityUnsupported' }));
    expect(JSON.stringify(result)).not.toContain('backend');
    const requirements = projectReceipt('dev.plugin.requirements', { pluginDirectory: '/workspace/demo', mutation: { action: 'add', capability: 'future', changed: true }, declared: ['future'], derived: ['aw.plugin-manifest.v3'], detected: [], effective: ['future'], unsupportedByCurrentAw: ['future'], observations: [] });
    expect(requirements.data).toMatchObject({ derived: ['aw.plugin-manifest.v3'], detected: [], unsupportedByCurrentAw: ['future'], mutation: { changed: true }, pluginDirectory: '/workspace/demo' });
  });

  it('distinguishes complete unhealthy source observations from failed queries', () => {
    const sources = [{ sourceId: 'empty', activeReady: false, compatibility: null }, { sourceId: 'broken', activeReady: false, errorCode: 'catalogGenerationUnavailable', compatibility: null }];
    const result = projectReceipt('source.status', { sources });
    expect(result.status).toBe('partial');
    expect(publicExitCode(result)).toBe(4);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'catalogGenerationUnavailable', subject: { sourceId: 'broken' } }));
    expect(projectReceipt('source.status', { sources: [sources[0]] }).status).toBe('success');
    expect(projectReceipt('source.status', { sources: [sources[1]] }).status).toBe('blocked');
  });

  it('retains source resolution and confirmation after confirmed activation', () => {
    const result = projectReceipt('source.sync', { sourceId: 'team', mode: 'sync', outcome: 'activated', activeChanged: true, resolution: { sourceIdentity: 'identity', logicalIdentity: 'logical', catalogVersion: '1.0.0', channel: 'latest', requestedRef: 'main', resolvedCommit: 'commit', manifestDigest: 'manifest', snapshotDigest: 'snapshot', rootDir: '/private/store' }, lastSync: { syncedAt: 'now', mode: 'sync', state: 'succeeded' }, impact: { impactSchemaVersion: 3, sourceId: 'team', primaryChange: null, inventoryComplete: true, references: [], affectedReferences: [{ category: 'config', sourceId: 'team', scope: 'user' }], changes: {}, errors: [] } }, { yes: true });
    expect(result.data).toMatchObject({ mode: 'sync', activeChanged: true, resolution: { resolvedCommit: 'commit' }, lastSync: { state: 'succeeded' }, confirmation: { required: true, provided: true } });
    expect(JSON.stringify(result)).not.toContain('/private/store');
  });

  it('keeps unknown cache sizes, actual deletions and confirmed effects', () => {
    const result = projectReceipt('cache.prune', { ok: false, overallState: 'partial', dryRun: false, entries: [{ storeKey: 'unknown', status: 'error', ageMs: null, reclaimableBytes: null, absolutePath: '/private/cache' }], deleted: [{ storeKey: 'old', bytes: 20 }], retained: [{ storeKey: 'unknown', reason: 'inspectionFailed' }], deletedBytes: 20, reclaimableBytes: null, errors: [{ code: 'catalogStoreInspectionFailed', message: 'Inspection failed.' }] }, { yes: true });
    expect(result.status).toBe('partial');
    expect(result.data).toMatchObject({ reclaimableBytes: null, deletedBytes: 20, preview: false, confirmation: { required: true, provided: true } });
    expect(JSON.stringify(result)).not.toContain('/private/cache');
  });

  it('retains review source paths and unavailable final facts without failing a completed inspection', () => {
    const result = projectReceipt('dev.review.inspect', { ok: true, view: 'review', target: { kind: 'plugin', path: '/workspace/demo' }, sources: ['/workspace/demo/SKILL.md'], skills: [{ skill: 'demo', sourcePath: '/workspace/demo/SKILL.md', profile: { platform: 'codex', scope: 'user', inputDigest: null }, finalPath: null, digest: null, state: 'missing', evidencePath: null }], issues: [{ code: 'materializationMissing', path: '/workspace/demo/SKILL.md', message: 'The final Skill is missing.' }] });
    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({ sources: ['/workspace/demo/SKILL.md'], skills: [{ finalPath: null, digest: null }], issues: [{ path: '/workspace/demo/SKILL.md' }] });
  });

  it('keeps saved config and failed package refresh separate and derives a safe retry', () => {
    const packageId = `pkg_${'1'.repeat(64)}`;
    const result = projectReceipt('plugin.config.set', { ok: false, overallState: 'partial', pluginId: 'team/demo', configWrite: 'succeeded', updatedKeys: ['enabled'], apply: {
      state: 'partial', targetResults: [], commandResults: [{ producer: { sourceId: 'team', sourceIdentity: 'identity', pluginName: 'consumer' },
        packageId, selector: 'team/consumer', action: 'unchanged', availability: 'ready', subcommands: ['publish'], hasFallback: false,
        state: 'failed', errors: [{ code: 'nativeToolSyncRequired', message: 'Refresh native tools first.' }],
        recoveryActions: ['run unsafe --yes', 'aw command package sync team/consumer --yes'] }],
    } }, { yes: true });
    expect(result.status).toBe('partial');
    expect(result.data).toMatchObject({ configWrite: 'succeeded', apply: { commandResults: [{ packageId, selector: 'team/consumer',
      action: 'unchanged', availability: 'ready', subcommands: ['publish'], hasFallback: false, state: 'failed',
      blockerCodes: ['nativeToolSyncRequired'], errors: [{ code: 'nativeToolSyncRequired' }] }] } });
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'nativeToolSyncRequired', subject: { pluginId: 'team/consumer', scope: 'user' } }));
    expect(result.nextActions).toContainEqual(expect.objectContaining({ argv: ['aw', 'command', 'package', 'sync', 'team/consumer'], requiresConfirmation: true }));
    expect(JSON.stringify(result.nextActions)).not.toContain('--yes');
    expect(JSON.stringify(result)).not.toContain('run unsafe');
  });

  it('omits nested backend objects while retaining unknown target results and policy schema', () => {
    const result = projectReceipt('target.set', { ok: false, scope: 'user', preferencesChanged: true, outputsMayHaveChanged: true, policy: { schemaVersion: 2, targets: ['codex'], exclusions: [] }, targetResults: [{ pluginId: 'team/demo', agent: 'codex', scope: 'user', delivery: { kind: 'native', platform: 'codex' }, execution: 'failed', observation: 'unknown', requiredBy: ['team/demo'], blockers: [{ code: 'writeFailed', message: 'Write failed.' }], backend: { error: new Error('secret'), context: { awHome: '/private/home' } } }], remainingTargets: [{ pluginId: 'team/demo', agent: 'codex', scope: 'user' }] });
    expect(result.status).toBe('partial');
    expect(result.data).toMatchObject({ schemaVersion: 3, policy: { schemaVersion: 2 }, nodeResults: [{ target: 'codex', execution: 'failed', postAssessment: null }] });
    expect(JSON.stringify(result)).not.toContain('backend');
    expect(JSON.stringify(result)).not.toContain('/private/home');
  });

  it('preserves business schemas but excludes private publication recovery paths', () => {
    const config = projectReceipt('plugin.config.get', { ok: true, configSchemaVersion: 5, fields: [{ key: 'token', valueState: 'redacted', value: '[redacted]' }] });
    expect(config.data).toMatchObject({ configSchemaVersion: 5, fields: [{ key: 'token', value: '[redacted]' }] });
    const plan = projectReceipt('dev.catalog.publish.plan', { ok: true, state: 'prepared', planDigest: 'plan', descriptor: { schemaVersion: 1, workspaceIdentity: 'workspace', remote: { name: 'origin', identityDigest: 'remote' } }, journalPath: '/private/aw/journal', repositoryPath: '/private/aw/repository' });
    expect(plan.data).toMatchObject({ prepared: true, state: 'prepared', descriptor: { schemaVersion: 1 } });
    expect(JSON.stringify(plan)).not.toContain('/private/aw');
    expect(plan.data).not.toHaveProperty('published');
  });

  it('preserves the full independent version-check report', () => {
    const result = projectReceipt('dev.plugin.validate', { ok: true, versionCheck: { schemaVersion: 3, policy: 'development', ok: true, base: { requested: 'HEAD', commit: 'abc' }, checkedPlugins: 1, checks: [{ plugin: 'demo', ok: true, status: 'unchanged', productionChanged: false, baseDigest: 'old', currentDigest: 'new', changedPaths: [], warnings: [], errors: [], backend: { privatePath: '/private/context' } }] } });
    expect(result.data).toMatchObject({ versionCheck: { schemaVersion: 3, policy: 'development', ok: true, checks: [{ plugin: 'demo', productionChanged: false, currentDigest: 'new' }] } });
    expect(JSON.stringify(result)).not.toContain('backend');
  });

  it('keeps an explicit author correction path but hides unrelated execution paths', () => {
    const result = projectReceipt('dev.plugin.validate', { ok: false, workspaceRoot: '/workspace', errors: ['Plugin root must use the canonical workspace path: /workspace/plugins/demo', 'Could not read /private/aw/execution/context.'] });
    expect(result.diagnostics[0]?.message).toContain('/workspace/plugins/demo');
    expect(result.diagnostics[1]?.message).toContain('Could not read');
    expect(JSON.stringify(result)).not.toContain('/private/aw');
  });

  it('retains uncertain remote writes and retries only the same publication identity', () => {
    const outcome = { state: 'uncertain', journalState: 'uncertain', remoteWriteAttempted: true, remoteVerified: false,
      branch: 'catalog', planDigest: `sha256:${'a'.repeat(64)}`, expectedCommit: 'commit', catalogVersion: '1.0.0', tag: 'catalog-v1.0.0',
    } satisfies CatalogPublicationFailureOutcome;
    // The real CLI failure receipt spreads outcome; it has no resolved workspace or remote.
    const receipt = { ok: false, code: 'catalogPublicationFailed', message: 'Remote reconciliation is required.', overallState: 'partial', ...outcome };
    const result = projectReceipt('dev.catalog.publish.apply', receipt, { yes: true });
    expect(result.status).toBe('partial');
    expect(publicExitCode(result)).toBe(4);
    expect(result.data).toMatchObject({ state: 'uncertain', journalState: 'uncertain', remoteWriteAttempted: true, remoteVerified: false, expectedCommit: 'commit' });
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'catalogPublicationFailed' }));
    expect(result.nextActions).toEqual([{ kind: 'manual', message: expect.stringContaining(outcome.planDigest) }]);
    // Only known resolved selection permits an executable same-plan suggestion.
    const resolved = projectReceipt('dev.catalog.publish.apply', { ...receipt, workspaceRoot: '/workspace', remote: 'publish' }, { yes: true });
    expect(resolved.nextActions).toEqual([expect.objectContaining({ argv: ['aw', 'dev', 'catalog', 'publish', 'apply', '--workspace-root', '/workspace', '--remote', 'publish', '--branch', 'catalog', '--expected-plan-digest', outcome.planDigest], requiresConfirmation: true })]);
  });

  // Test Value Gate: target.{set,exclude,include} must unify execution (r.apply) and
  // top-level preflight/blocked (no r.apply) receipts: preserve target.reasons and
  // hostConfigInvalid detail.path, exclude explained summary receipt.errors, and
  // avoid duplicate unscoped "user:" / "The affected inventory scope:" fallback actions.
  it.each([
    ['target.set', true], ['target.set', false],
    ['target.exclude', true], ['target.exclude', false],
    ['target.include', true], ['target.include', false],
  ] as const)('projects %s receipt consistently with hasApply=%s', (command, hasApply) => {
    const configPath = '/work/.codex/config.toml';
    const hostConfigIssue = {
      code: 'hostConfigInvalid',
      message: 'The host configuration is invalid.',
      subject: { target: 'codex', scope: 'project' as const },
      detail: { reasonCode: 'hostConfigSyntaxInvalid', path: configPath, format: 'toml' as const, line: 4, column: 2 },
    };
    const foreignIssue = { code: 'foreignOutput', message: 'Foreign output present.' };
    const reasonIssue = { code: 'platformInputDrift', message: 'Inputs changed and need sync.' };
    const target: RecoveryTarget = {
      pluginId: 'team/demo', agent: 'codex', scope: 'project', delivery: { kind: 'native', platform: 'codex' },
      relation: 'root', execution: hasApply ? 'failed' : 'not-run', observation: 'verified',
      blockers: [hostConfigIssue, foreignIssue],
      reasons: [reasonIssue],
      requiredBy: ['team/demo'],
    };
    const lifecycleReceipt: RecoveryReceipt = {
      schemaVersion: 1, kind: 'aw-recovery', scope: 'user', command: hasApply ? 'sync' : command.replace('.', ':'),
      ok: false, intent: { state: 'valid', roots: ['team/demo'] }, requestedRoots: ['team/demo'],
      requestedTargets: [{ pluginId: 'team/demo', agent: 'codex', scope: 'project', delivery: { kind: 'native', platform: 'codex' } }],
      selection: { agents: ['codex'], origin: 'preference', preferences: '' },
      blockers: [],
      // Roll-up summary errors duplicating located target blockers (unscoped) plus an independent global error.
      errors: [
        { code: 'hostConfigInvalid', message: 'Host config invalid summary.' },
        { code: 'foreignOutput', message: 'Foreign output summary.' },
        { code: 'sourceMissing', message: 'Catalog source missing.', subject: { sourceId: 'extra' } },
      ],
      targetResults: [target], remainingTargets: [{ pluginId: 'team/demo', agent: 'codex', scope: 'project', delivery: { kind: 'native', platform: 'codex' } }],
      recoveryActions: [], declarationChanged: false, preferencesChanged: hasApply, configChanged: false, outputsMayHaveChanged: false,
    };
    const input = hasApply
      ? { ...lifecycleReceipt, command: command.replace('.', ':'), policy: { schemaVersion: 2, targets: ['codex'], exclusions: [] }, apply: lifecycleReceipt }
      : { ...lifecycleReceipt, dryRun: true, policy: { schemaVersion: 2, targets: ['codex'], exclusions: [] } };
    const result = projectReceipt(command, input);
    expect(result.status).toBe(hasApply ? 'partial' : 'blocked');
    if (!hasApply) {
      expect(result.data).toMatchObject({ dryRun: true, changes: { requirements: 'none', preferences: 'none', config: 'none', sources: 'none', outputs: 'none' } });
    } else {
      expect(result.data).toMatchObject({ preferencesChanged: true });
    }
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'hostConfigInvalid', subject: { target: 'codex', scope: 'project' },
      detail: expect.objectContaining({ path: configPath, format: 'toml', line: 4, column: 2 }),
    }));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'platformInputDrift', severity: 'warning',
      subject: { pluginId: 'team/demo', target: 'codex', scope: 'project' },
    }));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'sourceMissing', subject: expect.objectContaining({ sourceId: 'extra' }),
    }));
    expect(result.nextActions).toContainEqual(expect.objectContaining({
      kind: 'command', argv: ['aw', 'target', 'recover-config', 'codex', '--scope', 'project', '--apply'],
    }));
    expect(result.nextActions).toContainEqual(expect.objectContaining({
      kind: 'manual', message: expect.stringContaining(`${configPath}:4:2`),
    }));
    expect(result.nextActions).toContainEqual(expect.objectContaining({
      kind: 'manual', message: expect.stringContaining('team/demo / codex / project'),
    }));
    expect(result.nextActions).toContainEqual(expect.objectContaining({
      kind: 'manual', message: expect.stringContaining('Catalog source extra'),
    }));
    // No duplicate unscoped fallback actions for explained target blockers.
    for (const action of result.nextActions) {
      if (action.kind === 'manual') {
        expect(action.message).not.toMatch(/^(?:user:|The affected inventory scope:)/u);
      }
    }
  });

  it('retains summary receipt errors carrying unique detail.reasonCode not present on target blockers', async () => {
    const { filterUnexplainedReceiptSummaryErrors } = await import('../../src/commands/public-lifecycle-result.js');
    const receipt: RecoveryReceipt = {
      schemaVersion: 1, kind: 'aw-recovery', scope: 'project', command: 'sync', ok: false,
      intent: { state: 'valid', roots: ['team/b'] }, requestedRoots: ['team/b'], requestedTargets: [],
      selection: { agents: ['generic'], origin: 'preference', preferences: '' },
      blockers: [],
      errors: [
        { code: 'operationReviewStale', message: 'Catalog state invalid.', subject: { sourceId: 'team' }, detail: { reasonCode: 'catalogGenerationStateInvalid' } },
        { code: 'operationReviewStale', message: 'Plain summary without detail.' },
      ],
      targetResults: [{
        pluginId: 'team/b', agent: 'generic', scope: 'project', delivery: null,
        execution: 'not-run', observation: 'unknown', requiredBy: ['team/b'],
        blockers: [{ code: 'operationReviewStale', message: 'Review stale.' }],
      }],
      remainingTargets: [], recoveryActions: [],
      declarationChanged: false, preferencesChanged: false, configChanged: false, outputsMayHaveChanged: false,
    };
    expect(filterUnexplainedReceiptSummaryErrors(receipt)).toEqual([
      expect.objectContaining({ code: 'operationReviewStale', detail: { reasonCode: 'catalogGenerationStateInvalid' } }),
    ]);
  });

  it('keeps per-plugin grokOfflineDeactivationResidual diagnostics and suppresses redundant detail-less hostConfigInvalid', async () => {
    const { uniqueLifecycleDiagnostics } = await import('../../src/output/lifecycle-diagnostics.js');
    const configPath = '/home/example/.grok/config.toml';
    const syntax = {
      code: 'hostConfigInvalid', severity: 'error' as const,
      message: 'The host configuration is invalid. Repair the file or back it up and reset it to rebuild AW entries.',
      subject: { target: 'grok', scope: 'user' as const },
      detail: { reasonCode: 'hostConfigSyntaxInvalid', path: configPath, format: 'toml' as const, line: 1, column: 9 },
    };
    const alphaResidual = {
      code: 'hostConfigInvalid', severity: 'error' as const,
      message: 'Manually remove "alpha" from [plugins].',
      subject: { pluginId: 'local/alpha', target: 'grok', scope: 'user' as const },
      detail: { reasonCode: 'grokOfflineDeactivationResidual', path: configPath },
    };
    const betaResidual = {
      code: 'hostConfigInvalid', severity: 'error' as const,
      message: 'Manually remove "beta" from [plugins].',
      subject: { pluginId: 'local/beta', target: 'grok', scope: 'user' as const },
      detail: { reasonCode: 'grokOfflineDeactivationResidual', path: configPath },
    };
    const genericUser = {
      code: 'hostConfigInvalid', severity: 'error' as const,
      message: 'The host configuration is invalid. Repair the file or back it up and reset it to rebuild AW entries.',
      subject: { target: 'grok', scope: 'user' as const },
    };
    const genericProject = {
      code: 'hostConfigInvalid', severity: 'error' as const,
      message: 'The host configuration is invalid. Repair the file or back it up and reset it to rebuild AW entries.',
      subject: { target: 'grok', scope: 'project' as const },
    };
    const result = uniqueLifecycleDiagnostics([
      genericUser,
      syntax,
      { ...syntax, severity: 'warning' as const },
      { ...alphaResidual, severity: 'warning' as const },
      alphaResidual,
      betaResidual,
      genericProject,
    ]);
    expect(result).toEqual([syntax, alphaResidual, betaResidual, genericProject]);
  });
});
