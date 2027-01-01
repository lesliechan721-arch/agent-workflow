import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const oracle = JSON.parse(readFileSync('oracle.json', 'utf8'));
assert.deepEqual(Object.keys(oracle), ['query']);
const accepts = action => action === oracle.query;
assert.equal(accepts('lookup'), true);
assert.equal(accepts('refund'), false);
