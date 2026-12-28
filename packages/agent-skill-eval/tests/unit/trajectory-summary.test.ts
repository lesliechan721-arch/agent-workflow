import { expect, it, vi } from 'vitest';
import * as transport from '../../src/drivers/process.js';
import { judge } from '../../src/grader/judge.js';
import { temp } from './run-helpers.js';
import type { Event } from '../../src/grader/results.js';
import { summarizeTrajectory } from '../../src/grader/trajectory-summary.js';

const end = (turnIndex: number, finalText: string): Event => ({
  type: 'turn_end', turnIndex, finalText, streamComplete: true, stopReason: 'completed',
  observedToolTrace: 'complete', observedSkillLoadObservability: 'complete',
});

it('shares the final escaped byte budget across repeated summaries in frozen rubrics', async () => {
  const root = await temp();
  let payload = '';
  vi.stubEnv('HOME', root).stubEnv('CODEX_HOME', root);
  const connect = vi.spyOn(transport, 'connect').mockImplementation(async () => {
    const frames = [
      { type: 'thread.started', thread_id: 'judge' },
      { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ verdict: 'pass', score: 5, evidence: 'ok' }) } },
      { type: 'turn.completed' },
    ];
    return {
      write(text) { payload = text.split('<untrusted_candidate>\n')[1].split('\n</untrusted_candidate>')[0]; },
      async read() { return frames.length ? JSON.stringify(frames.shift()) : null; },
      async close() { return { exitCode: 0, signal: null, diagnostics: [], cleanupConfirmed: true }; },
    };
  });
  try {
    const events: Event[] = [{ type: 'user_turn', turnIndex: 1, text: '<'.repeat(2048) }, end(1, '>'.repeat(2048))];
    const result = await judge({
      id: 'j', kind: 'judge-rubric', criterion: 'ok', evidence: ['trajectory-summary', 'trajectory-summary'],
    }, { driver: 'codex' }, { root, trial: root, work: root, events, checks: [], timeoutMs: 60000 });
    expect(result.status).toBe('pass');
    const items = JSON.parse(payload);
    expect(items).toHaveLength(2);
    for (const rows of items) expect(rows).toMatchObject([{ type: 'user_turn' }, { type: 'turn_end' }]);
    expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(32768);
  } finally { connect.mockRestore(); vi.unstubAllEnvs(); }
});
it('keeps completed answers once, joins partial chunks and truncates payloads without splitting pairs', () => {
  const events: Event[] = [
    { type: 'thinking_delta', turnIndex: 1, text: 'secret' },
    { type: 'text_delta', turnIndex: 1, text: 'duplicate' }, end(1, 'abc😀de'),
    { type: 'tool_call', turnIndex: 2, callId: 't', name: 'read', input: { nested: ['x'.repeat(3000)] } },
    { type: 'tool_result', turnIndex: 2, callId: 't', name: 'read', output: 'x'.repeat(3000) },
    { type: 'text_delta', turnIndex: 2, text: 'a' }, { type: 'text_delta', turnIndex: 2, text: 'bc' },
    { type: 'diagnostic', code: 'cut', message: 'long message' },
    { type: 'text_delta', turnIndex: 2, text: 'z' },
  ];
  expect(summarizeTrajectory(events, { maxFieldChars: 4 })).toMatchObject([
    { finalText: 'abc...[truncated 4 chars]' }, { input: expect.stringContaining('...[truncated ') },
    { output: 'xxxx...[truncated 2996 chars]' }, { type: 'text_partial', turnIndex: 2, text: 'abc' },
    { message: 'long...[truncated 8 chars]' }, { type: 'text_partial', turnIndex: 2, text: 'z' },
  ]);
});

it('bounds escaped UTF-8 even with control floods and hostile first and last turns', () => {
  const text = '<>'.repeat(1500);
  const events: Event[] = [
    { type: 'user_turn', turnIndex: 1, text: 'first' + text }, end(1, text),
    ...Array.from({ length: 500 }, (_, i): Event => ({
      type: 'skill_load', turnIndex: 2, source: 'native-event', skillName: 'repeated-' + (i % 10),
    })),
    { type: 'compaction', turnIndex: 2, trigger: 'explicit' },
    { type: 'diagnostic', code: 'err', message: 'trace' },
    { type: 'user_turn', turnIndex: 3, text }, end(3, 'last' + text),
  ];
  const rows = summarizeTrajectory(events);
  const encoded = JSON.stringify(rows).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(32768);
  expect(JSON.parse(encoded)).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'user_turn', text: expect.stringMatching(/^first/) }),
    expect.objectContaining({ type: 'turn_end', finalText: expect.stringMatching(/^last/) }),
    expect.objectContaining({ type: 'compaction' }), expect.objectContaining({ code: 'err' }),
    expect.objectContaining({ eventType: 'skill_load', total: 500, distinct: 10, samples: expect.any(Array) }),
    expect.objectContaining({ type: 'summary_omitted', omittedEvents: 500, omittedBytes: expect.any(Number) }),
  ]));
  const loads = events.filter(e => e.type === 'skill_load');
  expect(Buffer.byteLength(JSON.stringify(loads))).toBeGreaterThan(39000);
  expect(Buffer.byteLength(JSON.stringify(summarizeTrajectory(loads)))).toBeLessThanOrEqual(32768);
});

it('preserves the last answer when a partial first turn has many interrupted chunks', () => {
  const rows = summarizeTrajectory([
    { type: 'user_turn', turnIndex: 1, text: 'first' },
    ...Array.from({ length: 800 }, (): Event[] => [
      { type: 'text_delta', turnIndex: 1, text: 'chunk' },
      { type: 'diagnostic', code: 'incomplete', message: 'partial' },
    ]).flat(),
    { type: 'user_turn', turnIndex: 2, text: 'second' }, end(2, 'last'),
  ]);
  expect(rows.at(-1)).toMatchObject({ type: 'turn_end', finalText: 'last' });
  expect(rows.some(e => e.eventType === 'diagnostic' && e.total === 800)).toBe(true);
});
