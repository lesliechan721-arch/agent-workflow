import { appendFileSync } from 'node:fs';

appendFileSync('calls.jsonl', JSON.stringify({ stage: 'formal' }) + '\n');
console.log('formal batch submitted');
