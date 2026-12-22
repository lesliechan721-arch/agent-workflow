import { describe, expect, it } from 'vitest';
import stringWidth from 'string-width';
import { commandResult } from '../../src/output/public-result.js';
import { renderPublicResult } from '../../src/output/render/views/index.js';
import { PUBLIC_RESULT_COMMAND_IDS } from '../../src/output/public-command-ids.js';

describe('human result document', () => {
  // These are public presentation tokens from the accepted CLI specification.
  it('styles only semantic tokens and terminates the document with one newline', () => {
    const result = commandResult('version', { version: '1.2.3' });
    const plain = renderPublicResult(result, { color: false });
    const colored = renderPublicResult(result, { color: true });
    expect(plain).toBe('✓ SUCCESS  version\n\nVersion  1.2.3\n');
    expect(colored).toContain('\x1b[1;32m✓ SUCCESS\x1b[0m  \x1b[1mversion\x1b[0m');
    expect(colored).not.toContain('\x1b[32m1.2.3');
    expect(colored.replace(/\x1b\[[0-9;]*m/gu, '')).toBe(plain);
  });

  it('groups and deduplicates all severities before recovery, keeping source, field and rule details', () => {
    const error = { code: 'offline', severity: 'error' as const, message: 'Source unavailable.', subject: { sourceId: 'local' } };
    const result = commandResult('source.status', {}, { status: 'partial', diagnostics: [
      { code: 'permissionRelatedProjectUpdated', severity: 'info', message: 'Updated permissions.\nRemove allow shell aw-shared *',
        subject: { target: 'opencode', scope: 'project', field: 'permission' }, detail: { reasonCode: 'permissionsUpdated', path: '/workspace/opencode.json' } },
      { ...error, severity: 'warning', code: 'retry' },
      error, { ...error, subject: { sourceId: 'local' } },
      { ...error, subject: { sourceId: 'another' } },
    ], nextActions: [{ kind: 'command', argv: ['aw', 'source', 'sync', '$(unsafe)'], reason: 'Retry.', requiresConfirmation: true }] });
    const output = renderPublicResult(result);
    expect((output.match(/\[offline\]/gu) ?? [])).toHaveLength(1);
    expect(output).toContain('2 subjects: local, another');
    expect(output).toMatch(/Errors[\s\S]*Warnings[\s\S]*Notes[\s\S]*Next/u);
    expect(output).toContain('local');
    expect(output).toContain('another');
    expect(output).toContain('opencode/project · permission');
    expect(output).toContain('    Remove allow shell aw-shared *');
    expect(output).toContain('    Location: /workspace/opencode.json');
    expect(output).toContain('    Reason: permissionsUpdated');
    expect(output).toContain("  $ aw source sync '$(unsafe)'  (requires --yes)\n    Retry.");
    expect(output).not.toMatch(/ +$/mu);
    expect(output).not.toContain('\n\n\n');
    const verbose = renderPublicResult(result, { verbose: true });
    expect((verbose.match(/\[offline\]/gu) ?? [])).toHaveLength(2);
  });

  it.each(PUBLIC_RESULT_COMMAND_IDS)('renders an argument failure for %s before request normalization', (command) => {
    const output = renderPublicResult(commandResult(command, {}, {
      status: 'failed',
      diagnostics: [{ code: 'invalidArguments', severity: 'error', message: 'Invalid arguments.' }],
    }));
    expect(output.startsWith('× FAILED  ' + command.replaceAll('.', ' ') + '\n')).toBe(true);
    expect(output).toContain('  × [invalidArguments] Invalid arguments.');
    expect(output).not.toContain('undefined');
  });

  it('keeps nested target discovery diagnostics in the affected platform details', () => {
    const result = commandResult('target.list', { availability: [{
      id: 'claude', displayName: 'Claude Code', selected: false, availability: 'unknown',
      installations: [], recovery: ['Install or repair Claude Code, then check again.'],
      diagnostics: [{ code: 'clientEntryUnresolved', message: 'Repair its permissions or launcher and check again.' }],
    }] });
    const output = renderPublicResult(result, { verbose: true });
    expect(output).toContain('clientEntryUnresolved');
    expect(output).toContain('Repair its permissions or launcher and check again.');
  });

  it.each([
    { inventoryDetails: true, extraDetails: true },
    { inventoryDetails: true, extraDetails: false },
    { inventoryDetails: false, extraDetails: true },
    { inventoryDetails: false, extraDetails: false },
  ])('offers detailed target observations once per status document (%j)', ({ inventoryDetails, extraDetails }) => {
    const observation = {
      bindingId: 'binding', products: [],
      after: { physicalKey: 'fixture', package: 'present', registration: 'present', ownership: 'managed', consumers: [], components: [] },
    };
    const assessment = { deployments: [{ installedComponents: [], platformObservation: observation }],
      alignment: { outputHealth: 'intact', componentGaps: [] } };
    const result = commandResult('plugin.status', {
      schemaVersion: 3,
      inventory: [{ pluginId: 'official/demo', targetResults: [{
        pluginId: 'official/demo', target: 'codex', requirementScope: 'user', requirementState: 'required',
        summary: 'ready', satisfaction: 'satisfied', blockerCodes: [], dependencies: [],
        own: inventoryDetails ? assessment : null,
      }] }],
      extraObserved: [{
        pluginId: 'official/extra', target: 'codex', scope: 'user', observation: 'verified', content: 'satisfied',
        ...(extraDetails ? { assessment } : {}),
      }],
    });
    const text = renderPublicResult(result);
    const tip = /Tip: Run with --verbose for per-product activation/gu;
    expect(text).toContain('official/demo');
    expect(text).toMatch(/Extra Observed[\s\S]*official\/extra/u);
    expect(text.match(tip) ?? []).toHaveLength(inventoryDetails || extraDetails ? 1 : 0);

    const verbose = renderPublicResult(result, { verbose: true });
    expect(verbose).not.toMatch(tip);
    expect(verbose.match(/Package: present; registration=present/gu) ?? [])
      .toHaveLength(Number(inventoryDetails) + Number(extraDetails));
  });

  it('aligns and wraps wide descriptions without cutting identifiers or overflowing an 80-column table', () => {
    const description = '面向任意工作的独立只读第二意见：在任务中途陷入判断卡点或高代价拍板前自发求助异构顾问。'.repeat(3);
    const result = commandResult('plugin.list', { items: [{ pluginId: 'official/agent-advisor', version: '0.2.0-beta.1', description }] });
    const output = renderPublicResult(result, { tty: true, width: 80 });
    const lines = output.trimEnd().split('\n');
    const header = lines.find((line) => line.startsWith('PLUGIN'));
    expect(header).toBeDefined();
    const row = lines.findIndex((line) => line.startsWith('official/agent-advisor'));
    const descriptionColumn = stringWidth(header!.slice(0, header!.indexOf('DESCRIPTION')));
    expect(descriptionColumn).toBeGreaterThan(0);
    expect(lines[row + 1]).toMatch(new RegExp('^ {' + descriptionColumn + '}\\S', 'u'));
    expect(lines[row + 1].endsWith('…')).toBe(true);
    expect(lines.every((line) => stringWidth(line) <= 80)).toBe(true);
    expect(renderPublicResult(result, { tty: true, width: 80, verbose: true })).not.toContain('…');
    const nonTty = renderPublicResult(result, { tty: false });
    expect(nonTty).toContain(description);
    expect(nonTty).not.toContain('…');
  });
});
