#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { existsSync, appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';

const id = path.basename(process.argv[1]);
if (process.argv[2] === '--version') {
  console.log(id + ' 1.2.3');
  process.exit(0);
}
const env = process.env;
const trace = (method) => appendFileSync(process.argv[1] + '.log', JSON.stringify([env.HOME, method]) + '\n');
const send = (data) => console.log(JSON.stringify(data));
const agy = existsSync(path.join(env.HOME, '.gemini/antigravity-cli/antigravity-oauth-token'));
const expectedAgyArgs = ['acp', '--include-default-customizations=false', '--disable-telemetry', '--agent', 'aw-eval-judge'];
const requiredAgyDeny = ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'];
function validAgyDenyFiles(home) {
  const settingsPath = path.join(home, '.gemini/antigravity-cli/settings.json');
  const agentPath = path.join(home, '.gemini/config/agents/aw-eval-judge.md');
  if (!existsSync(settingsPath) || !existsSync(agentPath)) return false;
  try {
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const perms = settings?.permissions;
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readFileSync(agentPath, 'utf8'))?.[1];
    return settings?.toolPermission === 'strict' &&
      settings?.allowNonWorkspaceAccess === false &&
      Array.isArray(perms?.allow) && perms.allow.length === 0 &&
      Array.isArray(perms?.ask) && perms.ask.length === 0 &&
      Array.isArray(perms?.deny) &&
      perms.deny.every(item => typeof item === 'string' && item.trim()) &&
      requiredAgyDeny.every(rule => perms.deny.includes(rule)) &&
      Boolean(frontmatter) &&
      /^tools:\s*\[\]\r?$/m.test(frontmatter) &&
      /^excludeDefaultComponents:\s*true\r?$/m.test(frontmatter);
  } catch {
    return false;
  }
}
if (
  id === 'custom' &&
  (agy || env.OPENAI_API_KEY || env.ANTHROPIC_API_KEY || !process.argv.includes('--stdio'))
)
  process.exit(2);
if (id === 'agy' && (
  !agy ||
  process.argv.slice(2).length !== expectedAgyArgs.length ||
  expectedAgyArgs.some((arg, i) => process.argv[i + 2] !== arg) ||
  !validAgyDenyFiles(env.HOME)
))
  process.exit(3);
if (id === 'opencode' && (agy || process.argv.slice(2).join(' ') !== 'acp')) process.exit(7);
if (id === 'copilot' && (
  process.argv.slice(2).join(' ') !== '--acp --no-auto-update --disable-builtin-mcps --no-custom-instructions' ||
  env.COPILOT_AUTO_UPDATE !== 'false' || env.COPILOT_TELEMETRY_DISABLED !== 'true' ||
  env.COPILOT_GITHUB_TOKEN !== 'private-copilot-value' || env.GH_TOKEN || env.OPENAI_API_KEY
)) process.exit(8);
const multi = id === 'agy' || process.argv.includes('--stall') || process.argv.includes('--malformed');
const choices = multi ? ['v', 'failed', 'unconfirmed', 'claude-opus-5-5', 'gemini-4-carbon'] : id === 'copilot' ? ['auto', 'auto'] : id === 'opencode' ? ['opencode/demo-free'] : ['v'];
if (id === 'pi') {
  trace(process.argv[2]);
  if (!existsSync(path.join(env.PI_CODING_AGENT_DIR, 'auth.json')) || process.argv[2] !== '--list-models')
    process.exit(4);
  console.log('provider  model   context  max-out\nlocal     tiny    128k     16k');
  process.exit(0);
}
if (id === 'codex' && (process.argv[2] !== 'app-server' || !env.OPENAI_API_KEY || env.ANTHROPIC_API_KEY))
  process.exit(5);
if (id === 'claude' && (!env.ANTHROPIC_API_KEY || env.OPENAI_API_KEY || !process.argv.includes('--print')))
  process.exit(6);
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  trace(msg.method ?? msg.request?.subtype);
  if (id === 'claude' && msg.type === 'control_request' && msg.request.subtype === 'initialize') {
    send({
      type: 'control_response',
      response: { subtype: 'success', request_id: msg.request_id, response: { models: [{ value: 'opus' }] } },
    });
    continue;
  }
  if (msg.method === 'initialized') continue;
  const options = (currentValue, levels) => [
    { id: 'llm', category: 'model', currentValue, options: choices.map(value => ({ value })) },
    { id: 'effort', category: 'thought_level', currentValue: levels[0], options: levels.map(value => ({ value })) },
  ];
  if (msg.method === 'session/set_config_option' && msg.params.configId === 'llm' && msg.params.sessionId === 'fake') {
    const value = msg.params.value;
    trace(value);
    if (process.argv.includes('--stall')) continue;
    if (process.argv.includes('--malformed')) {
      console.log('{broken');
      continue;
    }
    if (value === 'failed') send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unsupported' } });
    else send({ jsonrpc: '2.0', id: msg.id, result: {
      configOptions: value === 'unconfirmed' ? options('v', ['xhigh']) : options(value, value === 'gemini-4-carbon' ? ['low'] : ['high']),
    } });
    continue;
  }
  const result =
    msg.method === 'initialize'
      ? { protocolVersion: 1 }
      : msg.method === 'model/list'
        ? {
            data: [
              { id: 'small', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
              { id: env.OPENAI_API_KEY },
              { id: ' -flag-model' },
              { id: 'white space' },
              { id: 'unusable@-flag' },
              { id: 'control\x01' },
            ],
          }
        : msg.method === 'session/new'
          ? {
              sessionId: 'fake',
              configOptions: multi ? options('v', ['xhigh']) : [{ category: 'model', currentValue: choices[0], options: choices.map((value) => ({ value })) }],
            }
          : null;
  send({ jsonrpc: '2.0', id: msg.id, result });
}
