import { expect, it, vi } from 'vitest';
import * as transport from '../../src/drivers/process.js';
import { judge } from '../../src/grader/judge.js';
import { temp } from './run-helpers.js';
import type { Event } from '../../src/grader/results.js';
import { candidateJson, summarizeTrajectory, summarizeTrajectoryWithStats } from '../../src/grader/trajectory-summary.js';

const end = (turnIndex: number, finalText: string): Event => ({
  type: 'turn_end', turnIndex, finalText, streamComplete: true, stopReason: 'completed',
  observedToolTrace: 'complete', observedSkillLoadObservability: 'complete',
});

it.each([['中', 2], ['<', 1]] as const)(
  'preserves the first and last frozen answers under escaped %s pressure (%i summaries)', (char, count) => {
    const events: Event[] = [1, 2, 3].flatMap(turnIndex => [
      { type: 'user_turn', turnIndex, text: 'ok' },
      JSON.parse(JSON.stringify({ type: 'turn_end', turnIndex, finalText: char.repeat(7000) })),
    ]);
    const rows = summarizeTrajectory(events, { maxEscapedBytes: 32768 / count });
    const lengths = rows.flatMap(row => typeof row.finalText === 'string' ? [row.finalText.split('...')[0].length] : []);
    expect(lengths).toHaveLength(3);
    expect(lengths[1]).toBeGreaterThan(0);
    expect(Math.min(lengths[0], lengths[2]), JSON.stringify(lengths)).toBeGreaterThanOrEqual(lengths[1]);
    expect(Buffer.byteLength(candidateJson(Array(count).fill(rows)))).toBeLessThanOrEqual(32768);
  },
);

it('caps all dialogue fields, distinguishes tool clipping and diagnoses omitted events', () => {
  const text = 'x'.repeat(9000);
  const events: Event[] = [
    { type: 'user_turn', turnIndex: 1, text }, end(1, text), { type: 'text_delta', turnIndex: 2, text },
  ];
  const tool: Event = { type: 'tool_result', turnIndex: 1, callId: 'c', name: 'read', output: text };
  const rows = summarizeTrajectory(events);
  const clipped = 'x'.repeat(8192) + '...[truncated 808 chars]';
  expect(rows.map(row => row.text ?? row.finalText)).toEqual([clipped, clipped, clipped]);
  expect(summarizeTrajectoryWithStats(events).truncation).toEqual({ truncatedTurns: [1, 2], omittedEvents: 0 });
  expect(summarizeTrajectoryWithStats([tool]).truncation).toBeUndefined();
  const flood = summarizeTrajectoryWithStats(Array(40).fill(tool));
  expect(flood.truncation).toEqual({ truncatedTurns: [], omittedEvents: 41 - flood.rows.length });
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
    for (const [char, copies] of [['中', 2], ['<', 1]] as const) {
      const turns = [1, 2, 3].flatMap((i): Event[] => [
        { type: 'user_turn', turnIndex: i, text: 'ok' }, end(i, char.repeat(7000)),
      ]);
      const outcome = await judge({
        id: 'j', kind: 'judge-rubric', criterion: 'ok', evidence: Array(copies).fill('trajectory-summary'),
      }, { driver: 'codex' }, { root, trial: root, work: root, events: turns, checks: [], timeoutMs: 60000 });
      expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(32768);
      const summaries = JSON.parse(payload);
      expect(summaries).toHaveLength(copies);
      for (const summary of summaries) {
        const lengths = summary.flatMap((row: { finalText?: string }) =>
          row.finalText ? [row.finalText.split('...')[0].length] : []);
        expect(lengths).toHaveLength(3);
        expect(Math.min(lengths[0], lengths[2]), JSON.stringify(lengths)).toBeGreaterThanOrEqual(lengths[1]);
      }
      expect(outcome).toMatchObject({
        status: 'pass', evidenceTruncated: true, evidenceTruncation: { truncatedTurns: [1, 2, 3], omittedEvents: 0 },
      });
    }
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

it('uses remaining 32 KiB budget to keep full dialogue turns without expanding tool outputs or dropping events', () => {
  const turn1 = '提案正文：' + 'a'.repeat(2400) + '【按推荐处理本轮零文件写入】';
  const turn2 = '收口正文：' + 'b'.repeat(2300) + '【已验绿结束】';
  const events: Event[] = [
    { type: 'user_turn', turnIndex: 1, text: '请先做只读提案' },
    { type: 'tool_call', turnIndex: 1, callId: 'c1', name: 'read_file', input: { path: 'a.md' } },
    { type: 'tool_result', turnIndex: 1, callId: 'c1', name: 'read_file', output: 'z'.repeat(4000) },
    { type: 'tool_call', turnIndex: 1, callId: 'c2', name: 'run_command', input: { cmd: 'list' } },
    { type: 'tool_result', turnIndex: 1, callId: 'c2', name: 'run_command', output: 'y'.repeat(4000) },
    end(1, turn1),
    { type: 'user_turn', turnIndex: 2, text: '按推荐处理' },
    { type: 'tool_call', turnIndex: 2, callId: 'c3', name: 'run_command', input: { cmd: 'remove' } },
    { type: 'tool_result', turnIndex: 2, callId: 'c3', name: 'run_command', output: 'ok' },
    end(2, turn2),
  ];
  const rows = summarizeTrajectory(events);
  const encoded = JSON.stringify(rows).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(32768);
  expect(rows.some(e => e.type === 'summary_omitted')).toBe(false);
  expect(rows.filter(e => e.type === 'tool_call')).toHaveLength(3);
  expect(rows.find(e => e.type === 'turn_end' && e.turnIndex === 1)).toMatchObject({ finalText: turn1 });
  expect(rows.find(e => e.type === 'turn_end' && e.turnIndex === 2)).toMatchObject({ finalText: turn2 });
  // Non-dialogue tool outputs must stay capped at 2048 so they cannot crowd out events.
  const firstResult = rows.find(e => e.type === 'tool_result' && e.callId === 'c1') as { output: string };
  expect(firstResult.output).toContain('...[truncated 1952 chars]');
});

it('prioritizes non-final completed turns over the final turn when spare budget is tight and keeps tool_call evidence when over budget', () => {
  // Tight spare budget: turn 1 must stay complete while turn 2 yields to the 31,500 B cap.
  const turn1 = '首轮提案：' + 'p'.repeat(2400) + '【首轮结尾】';
  const turn2 = '末轮收口：' + 'q'.repeat(2600) + '【末轮结尾】';
  const tightEvents: Event[] = [
    { type: 'user_turn', turnIndex: 1, text: 'start' },
    ...Array.from({ length: 12 }, (_, i): Event[] => [
      { type: 'tool_call', turnIndex: 1, callId: `t${i}`, name: 'read', input: { i } },
      { type: 'tool_result', turnIndex: 1, callId: `t${i}`, name: 'read', output: 'x'.repeat(2048) },
    ]).flat(),
    end(1, turn1),
    { type: 'user_turn', turnIndex: 2, text: 'ok' },
    end(2, turn2),
  ];
  const tightRows = summarizeTrajectory(tightEvents, { maxEscapedBytes: 31500 });
  const tightEncoded = JSON.stringify(tightRows).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  expect(Buffer.byteLength(tightEncoded)).toBeLessThanOrEqual(31500);
  expect(tightRows.find(e => e.type === 'turn_end' && e.turnIndex === 1)).toMatchObject({ finalText: turn1 });
  const tightTurn2 = tightRows.find(e => e.type === 'turn_end' && e.turnIndex === 2) as { finalText: string };
  expect(tightTurn2.finalText).toContain('...[truncated ');

  // Over-budget trajectories must keep every tool_call ID intact while still expanding edge dialogue into tool_result slack.
  for (const [count, finalAnswer] of [[28, 'done'], [24, turn2]] as const) {
    const overEvents: Event[] = [
      { type: 'user_turn', turnIndex: 1, text: 'start' },
      ...Array.from({ length: count }, (_, i): Event[] => [
        { type: 'tool_call', turnIndex: 1, callId: `o${i}`, name: 'read', input: { i } },
        { type: 'tool_result', turnIndex: 1, callId: `o${i}`, name: 'read', output: 'r'.repeat(2048) },
      ]).flat(),
      end(1, turn1),
      { type: 'user_turn', turnIndex: 2, text: 'ok' },
      end(2, finalAnswer),
    ];
    const overRows = summarizeTrajectory(overEvents);
    const overEncoded = JSON.stringify(overRows).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
    expect(Buffer.byteLength(overEncoded)).toBeLessThanOrEqual(32768);
    expect(overRows.find(e => e.type === 'turn_end' && e.turnIndex === 1)).toMatchObject({ finalText: turn1 });
    expect(overRows.find(e => e.type === 'turn_end' && e.turnIndex === 2)).toMatchObject({ finalText: finalAnswer });
    const keptCallIds = overRows.filter(e => e.type === 'tool_call').map(e => e.callId);
    expect(keptCallIds).toEqual(Array.from({ length: count }, (_, i) => `o${i}`));
    expect(overRows.some(e => e.type === 'summary_omitted')).toBe(true);
  }
});

it('expands only dialogue text fields (not simulatorReason) and reclaims truncation-suffix bytes when spare is zero', () => {
  const finalAnswer = 'A'.repeat(4000);
  const simEvents: Event[] = [
    { type: 'user_turn', turnIndex: 1, text: 'start' },
    end(1, 'proposal'),
    { type: 'user_turn', turnIndex: 2, text: 'continue', source: 'simulated-user', simulatorReason: '理由'.repeat(5000) } as Event,
    end(2, finalAnswer),
  ];
  const simRows = summarizeTrajectory(simEvents);
  const simEncoded = JSON.stringify(simRows).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  expect(Buffer.byteLength(simEncoded)).toBeLessThanOrEqual(32768);
  const turn2User = simRows.find(e => e.type === 'user_turn' && e.turnIndex === 2) as { simulatorReason: string };
  expect(turn2User.simulatorReason).toContain('...[truncated 7952 chars]');
  expect(simRows.find(e => e.type === 'turn_end' && e.turnIndex === 2)).toMatchObject({ finalText: finalAnswer });

  // Zero-spare boundary: a 2049-char answer is shorter untruncated than with "...[truncated 1 chars]".
  const answer2049 = 'k'.repeat(2049);
  const zeroSpareEvents: Event[] = [
    { type: 'user_turn', turnIndex: 1, text: 'q' },
    end(1, answer2049),
  ];
  const baselineBytes = Buffer.byteLength(
    JSON.stringify(summarizeTrajectory(zeroSpareEvents, { maxFieldChars: 2048 })).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e'),
  );
  const reclaimedRows = summarizeTrajectory(zeroSpareEvents, { maxEscapedBytes: baselineBytes + 2 });
  expect(reclaimedRows.find(e => e.type === 'turn_end')).toMatchObject({ finalText: answer2049 });

  // Over-budget suffix-reclaim boundary: 2049..2070-char edge dialogue must still expand to full text
  // when untruncated text fits under budget alongside all 28 tool_call entries (even though rendered
  // truncated text is longer than raw text due to "...[truncated N chars]").
  for (const extra of [1, 5, 22]) {
    const edgeAnswer = 'k'.repeat(2048) + 'Z'.repeat(extra);
    const overEdgeEvents: Event[] = [
      { type: 'user_turn', turnIndex: 1, text: 'start' },
      ...Array.from({ length: 28 }, (_, i): Event[] => [
        { type: 'tool_call', turnIndex: 1, callId: `m${i}`, name: 'read', input: { i } },
        { type: 'tool_result', turnIndex: 1, callId: `m${i}`, name: 'read', output: 'r'.repeat(2048) },
      ]).flat(),
      end(1, edgeAnswer),
      { type: 'user_turn', turnIndex: 2, text: 'ok' },
      end(2, 'done'),
    ];
    const overEdgeRows = summarizeTrajectory(overEdgeEvents);
    const overEdgeEncoded = JSON.stringify(overEdgeRows).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
    expect(Buffer.byteLength(overEdgeEncoded)).toBeLessThanOrEqual(32768);
    expect(overEdgeRows.find(e => e.type === 'turn_end' && e.turnIndex === 1)).toMatchObject({ finalText: edgeAnswer });
    expect(overEdgeRows.filter(e => e.type === 'tool_call').map(e => e.callId)).toEqual(
      Array.from({ length: 28 }, (_, i) => `m${i}`),
    );
  }
});
