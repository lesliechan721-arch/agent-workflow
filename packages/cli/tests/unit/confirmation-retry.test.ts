import { describe, expect, it } from 'vitest';
import { deploymentConfirmationEffects, reviewConfirmationMatches } from '../../src/lifecycle/confirmation.js';
import { buildConfirmationRetryAction, verifiedConfirmationRetrySpec } from '../../src/output/confirmation-retry.js';

describe('confirmation retries', () => {
  it('binds Pi approval to both the reviewed project and agent trust file', () => {
    const review = (projectRoot: string, destination: string) => ({
      required: true, provided: true, effects: deploymentConfirmationEffects({
        binding: { id: 'pi', platform: 'pi', scope: { kind: 'project', projectRoot }, route: 'pi-package',
          plugin: { sourceId: 'local', sourceIdentity: 'fixture', pluginId: 'local/demo', version: '1.0.0' },
          consumers: [], physicalKey: 'pkg', activationKey: 'pi', renderUnitIds: [] },
        operation: 'ensure', projections: [], expected: { components: [], unmet: [], omitted: [], sources: {} },
        evidence: { fingerprint: 'fixture', ownership: [], sharedReferences: 'none', nativeIdentity: null, contentMatches: false,
          layout: { packageRoot: 'pkg', activationPath: 'settings.json', supplementRoot: null, marketplaceName: null, marketplaceRoot: null } },
        effects: [{ id: 'trust', kind: 'trust-project', destination, destructive: false, physicalKey: 'pkg', componentIds: [] }],
      }),
    });
    const approved = review('/one', '/agent/trust.json');
    expect(approved.effects).toEqual([{ code: 'trustHostProject', impact: 'selected-scope', subject: { target: 'pi', scope: 'project' },
      message: 'Trust project /one in Pi (/agent/trust.json). Pi will load project-local settings, packages, skills, MCP servers, and extensions from this folder.' }]);
    expect(reviewConfirmationMatches(approved, review('/two', '/agent/trust.json'))).toBe(false);
    expect(reviewConfirmationMatches(approved, review('/one', '/other/trust.json'))).toBe(false);
  });

  it('never adds approval and uses only the explicitly requested JSON format', () => {
    const argv = ['aw', 'cache', 'prune', '-y', '--yes', '-j', '--json'];
    expect(buildConfirmationRetryAction({ commandId: 'cache.prune', argv })).toMatchObject({
      kind: 'command', argv: ['aw', 'cache', 'prune'], requiresConfirmation: true,
    });
    expect(buildConfirmationRetryAction({ commandId: 'cache.prune', argv, preserveExplicitJson: true })).toMatchObject({
      kind: 'command', argv: ['aw', 'cache', 'prune', '--json'], requiresConfirmation: true,
    });
  });

  it.each([
    'https://name:fixture-secret@example.invalid/org/catalog.git',
    'https://fixture-secret@example.invalid/org/catalog.git',
    'https://example.invalid/org/catalog.git?access_token=fixture-secret',
    'https://example.invalid/org/catalog.git#fixture-secret',
    'fixture-secret@example.invalid:org/catalog.git',
    'helper::fixture-secret',
  ])('withholds Git location %s', (git) => {
    const request = { positionals: ['team'], options: { git }, explicitJson: true };
    expect(verifiedConfirmationRetrySpec('source.add', { ...request, options: { git, defaultRef: true } })).toBeUndefined();
    expect(verifiedConfirmationRetrySpec('source.update', request)).toBeUndefined();
    expect(verifiedConfirmationRetrySpec('dev.catalog.publish.apply', {
      ...request, positionals: [], options: { remote: git },
    })).toBeUndefined();
  });

  it('retries a public Git source with its explicit negative options', () => {
    const git = 'https://example.invalid/org/catalog.git';
    const spec = verifiedConfirmationRetrySpec('source.update', {
      positionals: ['team'], options: { git, subdir: false, autoCheck: false }, explicitJson: true,
    });
    expect(spec).toBeDefined();
    expect(buildConfirmationRetryAction(spec!)).toMatchObject({
      argv: ['aw', 'source', 'update', 'team', '--git', git, '--no-subdir', '--no-auto-check', '--json'],
    });
  });

  it.each([
    { commandId: 'dev.plugin.remove' as const, positionals: ['demo'], options: { workspaceRoot: '/tmp/a\nb' } },
    { commandId: 'plugin.config.reset' as const, positionals: ['team/demo'], options: { target: ['codex', '-bad\u007f'] } },
  ])('withholds a retry for $commandId when an option value contains a control character', ({ commandId, positionals, options }) => {
    expect(verifiedConfirmationRetrySpec(commandId, { positionals, options, explicitJson: true })).toBeUndefined();
  });

  it('retains an empty target selection in a confirmation retry', () => {
    const spec = verifiedConfirmationRetrySpec('target.set', {
      positionals: [], options: { none: true, apply: true }, explicitJson: false,
    });
    expect(buildConfirmationRetryAction(spec!)).toMatchObject({
      argv: ['aw', 'target', 'set', '--none', '--apply'], reason: expect.stringContaining('same directory'),
    });
  });
});
