import { describe, expect, it } from 'vitest';
import { buildConfirmationRetryAction, verifiedConfirmationRetrySpec } from '../../src/output/confirmation-retry.js';

describe('confirmation retries', () => {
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
