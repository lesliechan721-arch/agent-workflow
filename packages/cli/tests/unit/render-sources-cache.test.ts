import { describe, expect, it } from 'vitest';
import { renderPublicResult } from '../../src/output/render/views/index.js';
import { projectReceipt } from '../../src/output/receipt-projection.js';

const storeKey = 'f3335236' + 'a'.repeat(56) + '/f818640b' + 'b'.repeat(56);
const cacheEntry = {
  storeKey, category: 'entry', status: 'retained', generationReference: 'none',
  ageMs: 5 * 24 * 60 * 60 * 1000, reclaimableBytes: null, reason: 'inactiveWithin30Days',
};

describe('source and cache output', () => {
  it('abbreviates cache store keys in default text and preserves full keys in verbose and JSON', () => {
    const result = projectReceipt('cache.status', {
      ok: true,
      entries: [cacheEntry],
      totals: { entries: 1, reclaimableEntries: 0, reclaimableBytes: null },
    });
    expect(result.data.entries[0]?.storeKey).toBe(storeKey);
    const plain = renderPublicResult(result);
    expect(plain).toContain('f3335236…/f818640b…');
    expect(plain).not.toContain(storeKey);
    expect(plain).toMatch(/0 reclaimable \(unknown\)/u);
    expect(plain).toMatch(/Retained\s+none\s+5d\s+unknown/u);
    expect(plain).toContain('inactiveWithin30Days');
    expect(plain).toContain('Tip: Run with --verbose for full cache store keys.');
    const verbosePlain = renderPublicResult(result, { verbose: true });
    expect(verbosePlain).toContain(storeKey);
    expect(verbosePlain).not.toContain('Tip: Run with --verbose for full cache store keys.');
    const tty = renderPublicResult(result, { tty: true, width: 100 });
    expect(tty).toContain('f3335236…/f818640b…');
    expect(tty).not.toContain(storeKey);
    expect(tty).toContain('Tip: Run with --verbose for full cache store keys.');
    expect(renderPublicResult(result, { tty: true, verbose: true })).toContain(storeKey);
  });

  it('shows the identity of each local snapshot and not just its shared digest prefix', () => {
    const output = renderPublicResult(projectReceipt('source.status', {
      sources: ['a', 'b'].map((id) => ({
        sourceId: id, configuration: { type: 'path' },
        active: { requestedRef: 'path', resolvedCommit: 'path:sha256:' + id.repeat(64) },
        activeReady: true, configMatchesActive: true,
      })),
    }));
    expect(output).toContain('path @ path:sha256:aaaaaaaa');
    expect(output).toContain('path @ path:sha256:bbbbbbbb');
  });

  it('does not mistake an unreadable store for a completed empty inspection', () => {
    for (const command of ['cache.status', 'cache.prune'] as const) {
      const receipt = projectReceipt(command, {
        ok: false, entries: [], ...(command === 'cache.prune' ? { dryRun: true, deleted: [], retained: [] } : {}),
        errors: [{ code: 'catalogStoreStateInvalid', message: 'The store could not be inspected.' }],
      });
      const output = renderPublicResult(receipt);
      expect(output).toContain('[catalogStoreStateInvalid]');
      expect(output).not.toContain('No cache entries.');
      expect(output).not.toMatch(/Inspected\s+0 entries/u);
      expect(output).not.toMatch(/Retained\s+0 entries/u);
    }
  });

  it('distinguishes an unchanged active snapshot from the remote candidate and reports missing capabilities', () => {
    const result = projectReceipt('source.status', {
      primarySourceId: 'official',
      complete: true,
      sources: [{
        sourceId: 'official', configuration: { type: 'git' },
        active: { requestedRef: 'catalog/beta', resolvedCommit: '5dcddc4' + '0'.repeat(33), logicalIdentity: 'catalog', snapshotDigest: 'a'.repeat(64) },
        activeReady: false, configMatchesActive: true, catalogVersion: '0.1.0-beta.90', channel: 'beta',
        lastSync: { state: 'succeeded', syncedAt: '2026-11-30T07:01:00Z' },
        compatibility: { state: 'unsupported', requiredCapabilities: ['aw.catalog-snapshot.v7', 'aw.new.v1'], missingCapabilities: ['aw.new.v1'] },
      }],
      remote: [{ sourceId: 'official', checked: true, candidate: { catalogVersion: '0.1.0-beta.91',
        resolvedCommit: '0'.repeat(40), requestedRef: 'catalog/beta', channel: 'beta', logicalIdentity: 'catalog', snapshotDigest: 'b'.repeat(64) }, outcome: 'checked' }],
    });
    const output = renderPublicResult(result);
    expect(output).toMatch(/official\*\s+git\s+beta\s+0\.1\.0-beta\.90\s+.*Unsupported/u);
    expect(output).toContain('catalog/beta @ 5dcddc4');
    expect(output).toContain('2026-11-30 07:01 UTC');
    expect(output).toContain('required: aw.catalog-snapshot.v7, aw.new.v1');
    expect(output).toContain('missing: aw.new.v1');
    expect(output).toContain('0.1.0-beta.91');
    expect(output).toContain('Update available');
  });
});

describe('write receipts', () => {
  it('makes preview and actual deletion distinguishable in cache prune', () => {
    const candidate = { ...cacheEntry, status: 'reclaimable', reclaimableBytes: 1024, reason: 'inactiveOlderThan30Days' };
    const retained = { ...cacheEntry, storeKey: 'retained-entry' };
    const common = { ok: true, overallState: 'succeeded', entries: [candidate, retained], reclaimableBytes: 1024 };
    const preview = renderPublicResult(projectReceipt('cache.prune', {
      ...common, dryRun: true, deleted: [], retained: [candidate, retained], deletedBytes: 0,
    }));
    expect(preview).toMatch(/Mode\s+Preview.*no deletion/u);
    expect(preview).toMatch(/Deleted\s+0 entries \(0 B\)/u);
    expect(preview).toMatch(/Reclaimable\s+none\s+5d\s+1 KiB/u);
    expect(preview).toContain('f3335236…/f818640b…');
    expect(preview).not.toContain(storeKey);
    const appliedReceipt = projectReceipt('cache.prune', {
      ...common, dryRun: false, deleted: [{ storeKey, bytes: 1024 }], retained: [retained], deletedBytes: 1024,
    }, { yes: true });
    const applied = renderPublicResult(appliedReceipt);
    expect(applied).toMatch(/Deleted\s+1 entries \(1 KiB\)/u);
    expect(applied).toMatch(/Retained\s+1 entries/u);
    expect(applied).toContain('f3335236…/f818640b…');
    expect(applied).not.toContain(storeKey);
    expect(applied).toMatch(/✓ Deleted\s+/u);
    expect(applied).toContain('inactiveWithin30Days');
    expect(renderPublicResult(appliedReceipt, { verbose: true })).toContain(storeKey);
    expect(renderPublicResult(appliedReceipt, { tty: true })).toContain('f3335236…/f818640b…');
  });

  it('shows activation and uncertain inventory without dumping private snapshot paths', () => {
    const result = projectReceipt('source.sync', {
      sourceId: 'official', mode: 'sync', outcome: 'activated', activeChanged: true,
      resolution: { catalogVersion: '1.0.0', channel: 'latest', requestedRef: 'catalog/latest', resolvedCommit: 'ab'.repeat(20),
        rootDir: '/private/store', snapshotDigest: 'candidate-digest' },
      impact: { inventoryComplete: false, references: [], affectedReferences: [{ category: 'config', sourceId: 'official', pluginId: 'official/demo', scope: 'user' }],
        changes: { removed: ['official/demo'] }, errors: [{ code: 'stateInventoryFailed' }] },
    }, { yes: true });
    const output = renderPublicResult(result);
    expect(output).toMatch(/Active changed\s+yes/u);
    expect(output).toContain('1.0.0');
    expect(output).toMatch(/Affected references\s+1/u);
    expect(output).toContain('Incomplete (impact unknown)');
    expect(output).toContain('1 removed');
    expect(output).not.toContain('/private/store');
    expect(renderPublicResult(result, { verbose: true })).toContain('official/demo');
    expect(renderPublicResult(result, { verbose: true })).toContain('candidate-digest');
  });
});
