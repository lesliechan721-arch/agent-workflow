import { describe, expect, it } from 'vitest';
import { commandResult } from '../../src/output/public-result.js';
import { renderPublicResult } from '../../src/output/render/views/index.js';

describe('command and self human results', () => {
  it.each(['arguments', 'options', 'commands', 'rules', 'effects', 'examples'])(
    'renders an incomplete Help receipt without dereferencing missing %s', (field) => {
      const help: Record<string, unknown> = {
        command: 'aw', description: 'AW', usage: 'aw [options]', resultSchema: { exitCodes: {} },
        arguments: [], options: [], commands: [], rules: [], effects: [], examples: [],
      };
      delete help[field];
      expect(renderPublicResult(commandResult('help', help))).not.toContain('Usage:');
    },
  );

  it('keeps manual and package recovery items while showing each executable command once', () => {
    const argv = ['aw', 'command', 'package', 'remove', 'team/demo'];
    const result = commandResult('command.package.sync', { recoveryActions: [
      '  aw  command package remove team/demo --yes  ', 'Inspect the retained package.',
    ], packages: [{ selector: 'team/demo', packageId: 'pkg_demo', availability: 'ready', subcommands: [],
      hasFallback: false, requiresPlatformContext: false, recoveryActions: ['Review the package files.'] }] }, {
      status: 'failed', nextActions: [{ kind: 'command', argv, requiresConfirmation: true, reason: 'Remove the retained package.' }],
    });
    const output = renderPublicResult(result);
    expect(output).toContain('Inspect the retained package.');
    expect(output).toContain('Review the package files.');
    expect(output).not.toContain('team/demo --yes');
    expect(output).toContain('team/demo  (requires --yes)');
  });

  it('keeps a short plugin command package selector compact before its status', () => {
    const result = commandResult('command.list', {
      packages: [{ selector: 'local/demo', packageId: 'pkg_demo', availability: 'ready', subcommands: ['check'],
        hasFallback: false, requiresPlatformContext: false, recoveryActions: [] }],
      orphanedPackages: [],
    });
    expect(renderPublicResult(result)).toMatch(/^local\/demo +✓ Ready +check +no$/mu);
  });

  it('shows routes, fallback and recovery for installed command packages', () => {
    const result = commandResult('command.list', {
      packages: [{ selector: 'local/tool', packageId: 'pkg_example', availability: 'ready',
        subcommands: ['check'], hasFallback: true, requiresPlatformContext: true,
        recoveryActions: ['aw command package sync local/tool --yes'] }],
      orphanedPackages: [],
    });
    const output = renderPublicResult(result);
    expect(output).toContain('Plugin Command Packages');
    expect(output).toContain('local/tool');
    expect(output).toContain('check');
    expect(output).toMatch(/fallback/iu);
    expect(output).toContain('aw command package sync local/tool --yes');
    expect(output).not.toMatch(/commands:\s*none/iu);
    expect(renderPublicResult(result, true)).toContain('pkg_example');
  });

  it('shows route selectors and exposes the complete published launch information only on verbose', () => {
    const result = commandResult('command.show', { commands: [{
      selector: 'local/tool', packageId: 'pkg_example', owner: { kind: 'plugin', producer: { sourceId: 'local', pluginName: 'tool' } },
      availability: 'ready', pluginVersion: '1.2.3', requiresPlatformContext: true,
      runtimeConfigPlatforms: ['codex', 'claude'], resourceRoot: '/published/resource',
      routes: { subcommands: [{ name: 'check', runner: 'node', entry: 'main.js', args: ['--fixed', 'two words'], cwd: 'resource' }] },
    }] });
    const output = renderPublicResult(result);
    expect(output).toContain('local/tool');
    expect(output).toContain('1.2.3');
    expect(output).toContain('check');
    expect(output).toContain('codex');
    expect(output).toContain('claude');
    expect(output).not.toContain('/published/resource');
    const verbose = renderPublicResult(result, true);
    expect(verbose).toContain('/published/resource');
    expect(verbose).toContain('pkg_example');
    expect(verbose).toContain('main.js');
    expect(verbose).toContain('two words');
  });

  it('distinguishes required and missing capabilities and preserves observations', () => {
    const result = commandResult('self.check', { awVersion: '1.0.0', coreVersion: '2.0.0',
      requiredCapabilities: ['aw.supported', 'aw.missing'], missingCapabilities: ['aw.missing'],
      observations: [{ code: 'aw-command-unmapped', blocking: false, path: 'SKILL.md', provenance: 'shell-fence', message: 'Declaration needs update.' }],
      capabilitySetDigest: 'digest_example',
    }, { status: 'blocked' });
    const output = renderPublicResult(result);
    expect(output).toContain('Required capabilities');
    expect(output).toContain('aw.supported');
    expect(output).toMatch(/aw\.missing[^\n]*Missing/iu);
    expect(output).toContain('aw-command-unmapped');
    expect(output).toContain('Declaration needs update.');
    expect(output).not.toContain('digest_example');
    expect(renderPublicResult(result, true)).toContain('digest_example');
  });

  it('groups self describe capabilities alphabetically by namespace prefix', () => {
    const result = commandResult('self.describe', {
      awVersion: '1.0.0',
      coreVersion: '2.0.0',
      capabilities: [
        'aw.skill-validation.v2',
        'aw.catalog-source.v3',
        'aw.plugin-recovery.v3',
        'aw.catalog-authoring.v2',
        'aw.skill-eval.v4',
        'aw.skill-eval.v5',
        'aw.skill-eval.v6',
        'aw.skill-eval.v7',
        'aw.skill-eval.v8',
        'aw.skill-eval.v9',
        'aw.skill-eval.v10',
        'aw.skill-eval.v11',
        'aw.plugin-manifest.v4',
      ],
      capabilitySetDigest: 'digest_example',
    });
    const output = renderPublicResult(result);
    expect(output).toContain('Capabilities (13)');
    expect(output).toMatch(
      /aw\.catalog \(2\)\n\s+aw\.catalog-authoring\.v2\n\s+aw\.catalog-source\.v3\n\s+• aw\.plugin \(2\)\n\s+aw\.plugin-manifest\.v4\n\s+aw\.plugin-recovery\.v3\n\s+• aw\.skill \(9\)\n\s+aw\.skill-eval\.v10\n\s+aw\.skill-eval\.v11\n\s+aw\.skill-eval\.v4\n\s+aw\.skill-eval\.v5\n\s+aw\.skill-eval\.v6\n\s+aw\.skill-eval\.v7\n\s+aw\.skill-eval\.v8\n\s+aw\.skill-eval\.v9\n\s+aw\.skill-validation\.v2/u,
    );
    expect(output).not.toContain('digest_example');
    expect(renderPublicResult(result, { verbose: true })).toContain('digest_example');
  });
});
