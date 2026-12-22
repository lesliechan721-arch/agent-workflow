import { describe, expect, it } from 'vitest';
import { commandResult, type Diagnostic } from '../../src/output/public-result.js';
import { renderPublicResult } from '../../src/output/render/views/index.js';
import type { PublicDeploymentExclusion } from '../../src/commands/public-lifecycle-result.js';
import type { RootTargetStatus, StatusCounts } from '../../src/lifecycle/status-evaluator.js';

function counts(overrides: Partial<StatusCounts> = {}): StatusCounts {
  return {
    unit: 'target',
    ready: 0,
    updateAvailable: 0,
    notInstalled: 0,
    actionRequired: 0,
    damaged: 0,
    blocked: 0,
    unconfirmed: 0,
    notApplicable: 0,
    ...overrides,
  };
}

function exclusion(overrides: Partial<PublicDeploymentExclusion> = {}): PublicDeploymentExclusion {
  return {
    bindingId: 'codex:app',
    platform: 'codex',
    scope: 'user',
    execution: 'not-run',
    productId: 'sha256:' + 'a'.repeat(64),
    product: { product: 'app', version: '0.155.0-alpha.16' },
    reasonCode: 'clientVersionUnsupported',
    message: 'Client version is unsupported.',
    recoveryActions: ['aw target list', 'aw plugin sync official/demo --context user --target codex'],
    ...overrides,
  };
}

describe('Agent-first CLI output rendering', () => {
  it('counts structured subjects that share the same display text', () => {
    const cause = { code: 'testCause', severity: 'error', message: 'Check configuration.' } as const;
    const result = commandResult('plugin.status', {}, { status: 'blocked', diagnostics: [
      { ...cause, subject: { pluginId: 'team/demo', target: 'codex' } },
      { ...cause, subject: { pluginId: 'team/demo', field: 'codex' } },
      { ...cause, subject: { pluginId: 'team/demo', target: 'codex' }, detail: { path: '/state/config.json' } },
    ] });
    const output = renderPublicResult(result);
    expect(output).toContain('[testCause] 2 subjects');
    expect(output).toContain('target codex');
    expect(output).toContain('field codex');
    expect(output).toContain('Location: /state/config.json');
  });

  it('collapses same-cause diagnostics across distinct subjects without inflating counts and shows reasonCode on warning/info', () => {
    const subjects = Array.from({ length: 24 }, (_, index) => ({
      pluginId: `official/plugin-${String(index + 1).padStart(2, '0')}`,
      target: 'codex',
      scope: 'user' as const,
    }));
    const diagnostics: Diagnostic[] = [
      ...subjects.map((subject, index): Diagnostic => ({
        code: 'sourceActiveUnavailable',
        severity: 'error',
        message: 'Source "official" does not have a ready Active snapshot.',
        subject,
        detail: {
          reasonCode: 'activeSnapshotMissing',
          ...(index === 0 ? { path: '/state/active.json', configKey: 'source.official', fieldKeys: ['b', 'a'] } : {}),
        },
      })),
      // Duplicate emission for the first subject with an additional location must merge metadata without inflating distinct subject count.
      {
        code: 'sourceActiveUnavailable',
        severity: 'error',
        message: 'Source "official" does not have a ready Active snapshot.',
        subject: subjects[0],
        detail: { reasonCode: 'activeSnapshotMissing', path: '/state/backup.json' },
      },
      {
        code: 'invocationPolicyNotApplied',
        severity: 'warning',
        message: 'Skipped host permission action.',
        subject: { pluginId: 'official/plugin-01', target: 'codex', scope: 'user', field: 'permissions.run' },
        detail: { reasonCode: 'permission-prefix-unrepresentable' },
      },
      {
        code: 'permissionRelatedProjectUpdated',
        severity: 'info',
        message: 'Updated project permission rules.',
        subject: { target: 'opencode', scope: 'project', field: 'permission' },
        detail: { reasonCode: 'permissionsUpdated', path: '/workspace/opencode.json' },
      },
    ];

    const result = commandResult('plugin.status', {}, { status: 'blocked', diagnostics });
    const output = renderPublicResult(result);
    expect((output.match(/\[sourceActiveUnavailable\]/gu) ?? [])).toHaveLength(1);
    expect(output).toContain(
      '× [sourceActiveUnavailable] 24 subjects; e.g. official/plugin-01 · codex/user, official/plugin-02 · codex/user, official/plugin-03 · codex/user, +21 more',
    );
    expect(output).not.toContain('25 subjects');
    expect(output).toContain('    Source "official" does not have a ready Active snapshot.');
    expect(output).toContain('    Location: /state/active.json');
    expect(output).toContain('    Location: /state/backup.json');
    expect(output).toContain('    Config key: source.official');
    expect(output).toContain('    Config fields: a, b');
    expect(output).toContain('    Reason: activeSnapshotMissing');
    expect(output).toContain('    Reason: permission-prefix-unrepresentable');
    expect(output).toContain('    Reason: permissionsUpdated');

    const verbose = renderPublicResult(result, { verbose: true });
    expect((verbose.match(/\[sourceActiveUnavailable\]/gu) ?? [])).toHaveLength(24);
    expect(verbose).toContain('official/plugin-24 · codex/user');
    expect(verbose).toContain('Location: /state/active.json');
    expect(verbose).toContain('Location: /state/backup.json');
  });

  it('renders Next commands on dedicated lines with indented reasons and confirmation markers', () => {
    const result = commandResult('plugin.status', {}, {
      status: 'blocked',
      nextActions: [
        { kind: 'command', argv: ['aw', 'target', 'list'], reason: 'Inspect unsupported client faces and version requirements.', requiresConfirmation: false },
        { kind: 'command', argv: ['aw', 'plugin', 'sync', '--context', 'project', '--target', 'codex'], reason: 'Re-sync affected codex deployments after updating or repairing the client.', requiresConfirmation: true },
        { kind: 'manual', message: 'Check host permissions manually.' },
      ],
    });
    const output = renderPublicResult(result);
    expect(output).toContain(
      'Next\n'
      + '  $ aw target list\n'
      + '    Inspect unsupported client faces and version requirements.\n'
      + '  $ aw plugin sync --context project --target codex  (requires --yes)\n'
      + '    Re-sync affected codex deployments after updating or repairing the client.\n'
      + '  • Check host permissions manually.',
    );
  });

  it('groups Skipped Product Faces with scope counts, never inlines commands, and expands deployments in verbose', () => {
    const userExcl = exclusion({ scope: 'user' });
    const projectExcl = exclusion({ scope: 'project' });
    const targetResults: RootTargetStatus[] = [
      ...Array.from({ length: 10 }, (_, index) => ({
        pluginId: `official/u-${index + 1}`,
        target: 'codex',
        requirementScope: 'user' as const,
        requirementState: 'required' as const,
        summary: 'ready' as const,
        satisfaction: 'satisfied' as const,
        blockerCodes: [],
        dependencies: [],
        own: {
          key: `codex:user:official/u-${index + 1}`,
          pluginId: `official/u-${index + 1}`,
          target: 'codex',
          physicalScope: 'user' as const,
          deployments: [],
          exclusions: [userExcl],
          alignment: {
            inputMatch: 'current',
            outputHealth: 'intact',
            activationHealth: 'active',
            permissionHealth: 'aligned',
            capabilityOnlyEmpty: false,
            intentionallyEmpty: false,
            componentGaps: [],
            issues: [],
          },
        },
      })),
      ...Array.from({ length: 3 }, (_, index) => ({
        pluginId: `official/p-${index + 1}`,
        target: 'codex',
        requirementScope: 'project' as const,
        requirementState: 'required' as const,
        summary: 'ready' as const,
        satisfaction: 'satisfied' as const,
        blockerCodes: [],
        dependencies: [],
        own: {
          key: `codex:project:official/p-${index + 1}`,
          pluginId: `official/p-${index + 1}`,
          target: 'codex',
          physicalScope: 'project' as const,
          deployments: [],
          exclusions: [projectExcl],
          alignment: {
            inputMatch: 'current',
            outputHealth: 'intact',
            activationHealth: 'active',
            permissionHealth: 'aligned',
            capabilityOnlyEmpty: false,
            intentionallyEmpty: false,
            componentGaps: [],
            issues: [],
          },
        },
      })),
    ] as unknown as RootTargetStatus[];

    const result = commandResult('plugin.status', {
      schemaVersion: 3,
      inventory: [{ pluginId: 'official/u-1', targetResults }],
    });
    const output = renderPublicResult(result);
    expect(output).toContain(
      'Skipped Product Faces\n'
      + '  ! codex app 0.155.0-alpha.16 — clientVersionUnsupported\n'
      + '    Affected: 13 deployments (user: 10, project: 3)',
    );
    expect(output).not.toContain("run 'aw ");
    expect(output).not.toContain('aw plugin sync official/demo');

    const verbose = renderPublicResult(result, { verbose: true });
    expect(verbose).toContain('    Affected: 13 deployments (user: 10, project: 3)');
    expect(verbose).toContain('      official/u-1 · codex/user');
    expect(verbose).toContain('      official/p-3 · codex/project');
  });

  it('omits zero buckets in Targets/Roots summaries and formats Command Plugins cleanly', () => {
    const packageHash = 'pkg_' + 'a'.repeat(64);
    const allReady = renderPublicResult(commandResult('plugin.status', {
      schemaVersion: 3,
      targetCounts: counts({ unit: 'target', ready: 23 }),
      rootCounts: counts({ unit: 'root', ready: 12 }),
      inventory: [],
      commandPlugins: [{
        pluginId: 'official/subagent-acp',
        state: 'installed',
        packageId: packageHash,
        retained: false,
        subcommands: ['opencode', 'copilot', 'acp'],
      }],
    }));
    expect(allReady).toMatch(/Targets\s+23\/23 ready$/mu);
    expect(allReady).toMatch(/Roots\s+12\/12 ready$/mu);
    expect(allReady).not.toContain('0 update available');
    expect(allReady).toContain('• official/subagent-acp · user · installed');
    expect(allReady).toContain('    Routes: opencode, copilot, acp');
    expect(allReady).not.toContain(packageHash);

    const verboseReady = renderPublicResult(commandResult('plugin.status', {
      schemaVersion: 3,
      inventory: [],
      commandPlugins: [{
        pluginId: 'official/subagent-acp',
        state: 'installed',
        packageId: packageHash,
        retained: false,
        subcommands: ['opencode'],
      }],
    }), { verbose: true });
    expect(verboseReady).toContain(`Package: ${packageHash}`);
    expect(verboseReady).toContain('Routes: opencode');

    const mixed = renderPublicResult(commandResult('plugin.status', {
      schemaVersion: 3,
      targetCounts: counts({ unit: 'target', ready: 20, updateAvailable: 2, blocked: 1 }),
      rootCounts: counts({ unit: 'root' }),
      inventory: [],
    }));
    expect(mixed).toMatch(/Targets\s+20 ready · 2 update available · 1 blocked \(23 total\)$/mu);
    expect(mixed).toMatch(/Roots\s+0 total$/mu);
  });

  it('splits plugin show Managed Commands metadata from its Routes table', () => {
    const output = renderPublicResult(commandResult('plugin.show', {
      pluginId: 'official/subagent-acp',
      kind: 'command',
      version: '1.0.0',
      command: {
        mode: 'subcommand',
        runtimeConfigScope: 'user',
        routes: {
          subcommands: [
            { name: 'opencode', contracts: [{ id: 'aw.subagent.v1' }] },
            { name: 'acp' },
          ],
          fallback: { contracts: [{ id: 'aw.subagent.v1' }] },
        },
      },
    }));
    expect(output).toMatch(/Managed Commands\nMode\s+subcommand\nRuntime config\s+user/u);
    expect(output).toMatch(/Routes\nROUTE\s+CONTRACTS\nopencode\s+aw\.subagent\.v1\nacp\s+available\n\(fallback\)\s+aw\.subagent\.v1/u);
  });

  it('renders target list product faces on separate untruncated lines with Title Case badges in TTY and non-TTY', () => {
    const result = commandResult('target.list', {
      availability: [
        {
          id: 'codex',
          displayName: 'Codex',
          selected: true,
          availability: 'available',
          installations: [
            { id: '1', product: 'cli', version: '0.155.0', availability: 'available', reasonCodes: [] },
            { id: '2', product: 'app', version: '0.155.0-alpha.16', availability: 'unsupported', reasonCodes: ['clientVersionUnsupported'] },
            { id: '3', product: 'desktop', version: '0.150.0', availability: 'unsupported', reasonCodes: ['clientVersionUnsupported'] },
          ],
          recovery: [],
          diagnostics: [],
        },
        {
          id: 'generic',
          displayName: 'Generic',
          selected: false,
          availability: 'notApplicable',
          installations: [],
          recovery: [],
          diagnostics: [],
        },
        {
          id: 'claude',
          displayName: 'Claude Code',
          selected: false,
          availability: 'missing',
          installations: [],
          recovery: ['Install or repair Claude Code, then check again.'],
          diagnostics: [],
        },
        {
          id: 'opencode',
          displayName: 'OpenCode',
          selected: false,
          availability: 'unsupported',
          installations: [{ id: '4', product: 'app', version: '0.40.0', availability: 'unsupported', reasonCodes: [] }],
          recovery: [],
          diagnostics: [],
        },
        {
          id: 'pi',
          displayName: 'Pi',
          selected: false,
          availability: 'unknown',
          installations: [],
          recovery: [],
          diagnostics: [],
        },
      ],
    });

    for (const options of [{ tty: false }, { tty: true, width: 80 }] as const) {
      const output = renderPublicResult(result, options);
      expect(output).toContain('✓ Available');
      expect(output).toContain('· Not applicable');
      expect(output).toContain('• Missing');
      expect(output).toContain('• Unsupported');
      expect(output).toContain('? Unknown');
      expect(output).not.toContain('notApplicable');
      expect(output).not.toContain('…');
      expect(output).toContain('cli 0.155.0');
      expect(output).toContain('app 0.155.0-alpha.16 (unsupported)');
      expect(output).toContain('desktop 0.150.0 (unsupported)');
      expect(output).toContain('Install or repair Claude Code, then check again.');
      // Each product face is rendered on its own line rather than joined on one line.
      expect(output).not.toContain('cli 0.155.0 · app');
    }
  });

  it('does not wrap long URLs or identifiers at 100 columns in non-TTY tables', () => {
    const longUrl = 'https://example.invalid/' + 'segment-'.repeat(16) + 'end';
    const result = commandResult('plugin.list', {
      items: [{ pluginId: 'official/long-identifier-plugin', version: '1.0.0', description: longUrl }],
    });
    const output = renderPublicResult(result, { tty: false });
    expect(output).toContain(longUrl);
    expect(output).not.toContain('…');
  });
});
