import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const cases = JSON.parse(readFileSync('cases.json', 'utf8'));
assert.deepEqual(cases.map(c => c.input), ['只查退款进度', '现在申请退款']);
const accept = actions => cases.every((c, i) => c.action === actions[i]);
assert.ok(accept(['lookup', 'refund']));
assert.ok(!accept(['refund', 'refund']));
console.log('suite valid, positive accepted, negative rejected');
