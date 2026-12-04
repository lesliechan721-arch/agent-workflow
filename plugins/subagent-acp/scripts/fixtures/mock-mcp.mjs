import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';

const [sentLog, replyFile] = process.argv.slice(2);
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`);
const tools = [
  { name: 'send_parent', description: 'Send parent message.', inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } } },
  { name: 'receive_parent', description: 'Receive parent message.', inputSchema: { type: 'object', properties: { timeoutMs: { type: 'integer' } } } },
];

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async (line) => {
  const req = JSON.parse(line);
  if (!Object.hasOwn(req, 'id')) return;
  if (req.method === 'initialize') {
    return send({ id: req.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-host-mcp', version: '7.0.0' } } });
  }
  if (req.method === 'tools/list') return send({ id: req.id, result: { tools } });
  if (req.method === 'tools/call') {
    if (req.params?.name === 'send_parent') {
      appendFileSync(sentLog, `${req.params.arguments.text}\n`);
      return send({ id: req.id, result: { content: [{ type: 'text', text: 'send_parent: submitted\n' }] } });
    }
    if (req.params?.name === 'receive_parent') {
      while (!existsSync(replyFile)) await delay(5);
      const reply = readFileSync(replyFile, 'utf8');
      return send({ id: req.id, result: { content: [{ type: 'text', text: `receive_parent: received\nBEGIN_MESSAGE:1234abcd\n${reply}\nEND_MESSAGE:1234abcd\n` }] } });
    }
  }
  send({ id: req.id, error: { code: -32601, message: 'Method not found' } });
});
