import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { test } from 'node:test';

import { parse as parseYaml } from 'yaml';

const WORKFLOW_URL = new URL('../../.github/workflows/native-platform-qualification.yml', import.meta.url);

// Static contract exception: GitHub Actions evaluates schedule, pull_request, and workflow_dispatch
// triggers, job conditions, matrix expansions, timeouts, and env expressions; behavior test is not
// suitable because Actions does not expose a local schedule/matrix execution engine.

function isTruthy(value) {
  return value !== false && value !== null && value !== undefined && value !== 0 && value !== '' && !Number.isNaN(value);
}

function toActionsNumber(value) {
  if (value === null || value === undefined || value === false || value === '') return 0;
  if (value === true) return 1;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return 0;
    return Number(trimmed);
  }
  return Number.NaN;
}

function toActionsString(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return '';
}

function actionsEquals(left, right) {
  const a = left === undefined ? null : left;
  const b = right === undefined ? null : right;
  if (a === null && b === null) return true;
  if (typeof a === 'string' && typeof b === 'string') {
    return a.toLowerCase() === b.toLowerCase();
  }
  if (typeof a === typeof b) {
    return a === b;
  }
  return toActionsNumber(a) === toActionsNumber(b);
}

function tokenizeExpression(source) {
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/u.test(ch)) {
      i += 1;
      continue;
    }
    if (source.startsWith('&&', i) || source.startsWith('||', i) || source.startsWith('==', i) || source.startsWith('!=', i)) {
      tokens.push({ type: 'op', value: source.slice(i, i + 2) });
      i += 2;
      continue;
    }
    if ('!(),.'.includes(ch)) {
      tokens.push({ type: ch, value: ch });
      i += 1;
      continue;
    }
    if (ch === "'") {
      i += 1;
      let str = '';
      while (i < source.length) {
        if (source[i] === "'") {
          if (source[i + 1] === "'") {
            str += "'";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        str += source[i];
        i += 1;
      }
      tokens.push({ type: 'string', value: str });
      continue;
    }
    if (/[0-9]/u.test(ch) || (ch === '-' && /[0-9]/u.test(source[i + 1] ?? ''))) {
      let end = i + 1;
      while (end < source.length && /[0-9.]/u.test(source[end])) end += 1;
      tokens.push({ type: 'number', value: Number(source.slice(i, end)) });
      i = end;
      continue;
    }
    if (/[A-Za-z_]/u.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[A-Za-z0-9_-]/u.test(source[end])) end += 1;
      tokens.push({ type: 'ident', value: source.slice(i, end) });
      i = end;
      continue;
    }
    throw new Error(`Unsupported token in GitHub Actions expression at index ${i}: ${source.slice(i)}`);
  }
  return tokens;
}

function getPropertyCaseInsensitive(target, key) {
  if (target === null || target === undefined || typeof target !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(target, key)) return target[key];
  const lower = key.toLowerCase();
  for (const [entryKey, entryValue] of Object.entries(target)) {
    if (entryKey.toLowerCase() === lower) return entryValue;
  }
  return null;
}

function evaluateActionsExpression(source, context) {
  const tokens = tokenizeExpression(source);
  let pos = 0;

  const peek = () => tokens[pos] ?? null;
  const consume = (expectedType) => {
    const token = tokens[pos];
    if (!token || (expectedType && token.type !== expectedType)) {
      throw new Error(`Unexpected token ${JSON.stringify(token)} (expected ${expectedType}) in expression: ${source}`);
    }
    pos += 1;
    return token;
  };

  function callFunction(name, args) {
    switch (name.toLowerCase()) {
      case 'cancelled':
        return Boolean(context.cancelled);
      case 'always':
        return true;
      case 'success':
        return context.success !== false;
      case 'fromjson':
        return JSON.parse(toActionsString(args[0]));
      case 'tojson':
        return JSON.stringify(args[0] === undefined ? null : args[0]);
      case 'contains': {
        const [search, item] = args;
        if (Array.isArray(search)) return search.some((entry) => actionsEquals(entry, item));
        return toActionsString(search).toLowerCase().includes(toActionsString(item).toLowerCase());
      }
      case 'startswith':
        return toActionsString(args[0]).toLowerCase().startsWith(toActionsString(args[1]).toLowerCase());
      case 'format': {
        const template = toActionsString(args[0]);
        return template.replace(/\{\{|\}\}|\{(\d+)\}/gu, (match, index) => {
          if (match === '{{') return '{';
          if (match === '}}') return '}';
          return toActionsString(args[Number(index) + 1]);
        });
      }
      default:
        throw new Error(`Unsupported GitHub Actions function "${name}" in expression: ${source}`);
    }
  }

  function parsePrimary() {
    const token = peek();
    if (!token) throw new Error(`Unexpected end of expression: ${source}`);
    if (token.type === '(') {
      consume('(');
      const value = parseOr();
      consume(')');
      return value;
    }
    if (token.type === 'string' || token.type === 'number') {
      consume();
      return token.value;
    }
    if (token.type === 'ident') {
      consume('ident');
      const lower = token.value.toLowerCase();
      if (lower === 'true') return true;
      if (lower === 'false') return false;
      if (lower === 'null') return null;

      if (peek()?.type === '(') {
        consume('(');
        const args = [];
        if (peek()?.type !== ')') {
          args.push(parseOr());
          while (peek()?.type === ',') {
            consume(',');
            args.push(parseOr());
          }
        }
        consume(')');
        return callFunction(token.value, args);
      }

      let value = getPropertyCaseInsensitive(context, token.value);
      while (peek()?.type === '.') {
        consume('.');
        const prop = consume('ident').value;
        value = getPropertyCaseInsensitive(value, prop);
      }
      return value;
    }
    throw new Error(`Unexpected token ${JSON.stringify(token)} in expression: ${source}`);
  }

  function parseUnary() {
    if (peek()?.type === '!') {
      consume('!');
      return !isTruthy(parseUnary());
    }
    return parsePrimary();
  }

  function parseEquality() {
    let left = parseUnary();
    while (peek()?.type === 'op' && (peek().value === '==' || peek().value === '!=')) {
      const op = consume('op').value;
      const right = parseUnary();
      left = op === '==' ? actionsEquals(left, right) : !actionsEquals(left, right);
    }
    return left;
  }

  function parseAnd() {
    let left = parseEquality();
    while (peek()?.type === 'op' && peek().value === '&&') {
      consume('op');
      const right = parseEquality();
      left = isTruthy(left) ? right : left;
    }
    return left;
  }

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === 'op' && peek().value === '||') {
      consume('op');
      const right = parseAnd();
      left = isTruthy(left) ? left : right;
    }
    return left;
  }

  const result = parseOr();
  if (pos !== tokens.length) {
    throw new Error(`Unconsumed tokens starting at ${JSON.stringify(tokens[pos])} in expression: ${source}`);
  }
  return result;
}

function evaluateField(raw, context) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  const singleExpr = /^\$\{\{([\s\S]*)\}\}$/u.exec(trimmed);
  if (singleExpr && !singleExpr[1].includes('${{') && !singleExpr[1].includes('}}')) {
    return evaluateActionsExpression(singleExpr[1], context);
  }
  if (!raw.includes('${{')) return raw;
  return raw.replace(/\$\{\{([\s\S]*?)\}\}/gu, (_, expr) => toActionsString(evaluateActionsExpression(expr, context)));
}

function evaluateCondition(rawIf, context) {
  if (rawIf === undefined) return context.success !== false;
  if (typeof rawIf === 'boolean') return rawIf;
  const trimmed = String(rawIf).trim();
  const unwrapped = /^\$\{\{([\s\S]*)\}\}$/u.exec(trimmed);
  return isTruthy(evaluateActionsExpression(unwrapped ? unwrapped[1] : trimmed, context));
}

function expandMatrix(rawMatrix, context) {
  if (!rawMatrix || typeof rawMatrix !== 'object') return [null];
  const axes = [];
  for (const [key, rawValue] of Object.entries(rawMatrix)) {
    if (key === 'include' || key === 'exclude') continue;
    const values = evaluateField(rawValue, context);
    assert.ok(Array.isArray(values), `Matrix axis "${key}" must evaluate to an array, got ${JSON.stringify(values)}`);
    axes.push([key, values]);
  }

  let rows = axes.length > 0 ? [{}] : [];
  for (const [key, values] of axes) {
    rows = rows.flatMap((row) => values.map((value) => ({ ...row, [key]: value })));
  }

  const excludes = rawMatrix.exclude ? evaluateField(rawMatrix.exclude, context) : [];
  if (Array.isArray(excludes) && excludes.length > 0) {
    rows = rows.filter((row) => !excludes.some((rule) =>
      Object.entries(rule).every(([key, value]) => key in row && actionsEquals(row[key], value))));
  }

  const includes = rawMatrix.include ? evaluateField(rawMatrix.include, context) : [];
  if (Array.isArray(includes) && includes.length > 0) {
    for (const rawEntry of includes) {
      const entry = Object.fromEntries(
        Object.entries(rawEntry).map(([key, value]) => [key, evaluateField(value, context)]),
      );
      const axisKeys = axes.map(([key]) => key);
      const matched = rows.filter((row) => axisKeys.every((key) => !(key in entry) || actionsEquals(row[key], entry[key])));
      if (matched.length > 0) {
        for (const row of matched) Object.assign(row, entry);
      } else {
        rows.push(entry);
      }
    }
  }

  return rows;
}

function defaultWorkflowDispatchInputs(workflow) {
  const defined = workflow.on?.workflow_dispatch?.inputs ?? {};
  const defaults = {};
  for (const [name, spec] of Object.entries(defined)) {
    defaults[name] = spec?.default ?? null;
  }
  return defaults;
}

function simulateWorkflow(workflow, { eventName, label = null, inputs = {}, cancelled = false }) {
  const resolvedInputs = eventName === 'workflow_dispatch'
    ? { ...defaultWorkflowDispatchInputs(workflow), ...inputs }
    : {};
  const github = {
    event_name: eventName,
    sha: 'a'.repeat(40),
    event: label === null ? {} : { label: { name: label } },
  };
  const needsState = {};
  const results = {};

  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    const depIds = Array.isArray(job.needs) ? job.needs : (job.needs ? [job.needs] : []);
    const needs = {};
    for (const depId of depIds) {
      needs[depId] = { result: needsState[depId] ?? 'skipped' };
    }
    const depsSucceeded = depIds.every((depId) => needsState[depId] === 'success');
    const baseContext = { github, inputs: resolvedInputs, needs, cancelled, success: depsSucceeded };
    const enabled = evaluateCondition(job.if, baseContext);
    needsState[jobId] = enabled ? 'success' : 'skipped';

    if (!enabled) {
      results[jobId] = { enabled: false, instances: [] };
      continue;
    }

    const matrixRows = job.strategy?.matrix ? expandMatrix(job.strategy.matrix, baseContext) : [null];
    const instances = matrixRows.map((matrix) => {
      const jobContext = { ...baseContext, matrix: matrix ?? {} };
      const env = {};
      for (const [key, value] of Object.entries(job.env ?? {})) {
        env[key] = evaluateField(value, { ...jobContext, env });
      }
      const fullContext = { ...jobContext, env };
      const runsOn = job['runs-on'] ? evaluateField(job['runs-on'], fullContext) : null;
      const timeoutMinutes = job['timeout-minutes'] !== undefined
        ? evaluateField(job['timeout-minutes'], fullContext)
        : null;
      const name = job.name ? evaluateField(job.name, fullContext) : jobId;
      const steps = (job.steps ?? []).map((step) => ({
        name: step.name ?? step.uses ?? '<unnamed>',
        uses: step.uses ?? null,
        continueOnError: Boolean(step['continue-on-error']),
        enabled: evaluateCondition(step.if, fullContext),
        artifactName: step.uses?.startsWith('actions/upload-artifact@')
          ? evaluateField(step.with?.name, fullContext)
          : null,
      }));
      return { name, uses: job.uses ?? null, runsOn, timeoutMinutes, matrix, env, steps };
    });

    results[jobId] = { enabled: true, instances };
  }

  return results;
}

test('native-platform-qualification workflow defines weekly Sunday UTC 02:00 schedule with read-only permissions', async () => {
  const workflow = parseYaml(await fs.readFile(WORKFLOW_URL, 'utf8'));
  assert.deepEqual(workflow.on.schedule, [{ cron: '0 2 * * 0' }]);
  assert.deepEqual(workflow.permissions, { contents: 'read', actions: 'read' });
});

test('schedule event expands to 15 full-component qualification jobs plus candidate and native-windows-job without standalone interface-probes', async () => {
  const workflow = parseYaml(await fs.readFile(WORKFLOW_URL, 'utf8'));
  const plan = simulateWorkflow(workflow, { eventName: 'schedule' });

  assert.equal(plan['native-windows-job'].enabled, true);
  assert.equal(plan['native-windows-job'].instances[0].uses, './.github/workflows/windows-job.yml');
  assert.equal(plan.candidate.enabled, true);
  assert.equal(plan.candidate.instances[0].runsOn, 'ubuntu-24.04');

  assert.equal(plan['qualify-posix'].enabled, true);
  assert.equal(plan['qualify-posix'].instances.length, 8);
  assert.deepEqual(
    plan['qualify-posix'].instances.map((entry) => [entry.runsOn, entry.matrix.clients]),
    [
      ['ubuntu-24.04', 'pi,claude'],
      ['ubuntu-24.04', 'copilot,codex,grok,opencode'],
      ['ubuntu-24.04-arm', 'pi,claude'],
      ['ubuntu-24.04-arm', 'copilot,codex,grok,opencode'],
      ['macos-15-intel', 'pi,claude'],
      ['macos-15-intel', 'copilot,codex,grok,opencode'],
      ['macos-15', 'pi,claude'],
      ['macos-15', 'copilot,codex,grok,opencode'],
    ],
  );
  for (const entry of plan['qualify-posix'].instances) {
    assert.equal(entry.timeoutMinutes, 180, `${entry.name}: timeout-minutes`);
    assert.equal(entry.env.AW_QUALIFICATION_PUBLIC_COMPONENTS, '1', `${entry.name}: AW_QUALIFICATION_PUBLIC_COMPONENTS`);
    assert.equal(entry.env.ANTIGRAVITY_PUBLIC_AW, '0', `${entry.name}: ANTIGRAVITY_PUBLIC_AW`);
    assert.equal(entry.env.RUN_HOST_CHECKS, entry.matrix.clients === 'pi,claude' ? '1' : '0', `${entry.name}: RUN_HOST_CHECKS`);
    const expectedConcurrency = entry.runsOn === 'macos-15-intel' ? '1' : (entry.runsOn === 'macos-15' ? '2' : '3');
    assert.equal(entry.env.AW_QUALIFICATION_CONCURRENCY, expectedConcurrency, `${entry.name}: AW_QUALIFICATION_CONCURRENCY`);

    const probeStep = entry.steps.find((step) => step.name === 'Observe fixed Antigravity interfaces without credentials');
    const shouldRunEmbeddedProbe = entry.runsOn === 'ubuntu-24.04' && entry.matrix.clients === 'pi,claude';
    assert.equal(probeStep?.enabled, shouldRunEmbeddedProbe, `${entry.name}: embedded interface probe`);
    assert.equal(probeStep?.continueOnError, true, `${entry.name}: embedded interface probe must stay non-blocking`);
  }

  assert.equal(plan['qualify-windows'].enabled, true);
  assert.equal(plan['qualify-windows'].instances.length, 6);
  assert.deepEqual(
    plan['qualify-windows'].instances.map((entry) => [entry.runsOn, entry.matrix.clients]),
    [
      ['windows-2025', 'pi,claude'],
      ['windows-2025', 'codex,opencode'],
      ['windows-2025', 'copilot,grok'],
      ['windows-11-arm', 'pi,claude'],
      ['windows-11-arm', 'codex,opencode'],
      ['windows-11-arm', 'copilot,grok'],
    ],
  );
  for (const entry of plan['qualify-windows'].instances) {
    assert.equal(entry.timeoutMinutes, 180, `${entry.name}: timeout-minutes`);
    assert.equal(entry.env.AW_QUALIFICATION_PUBLIC_COMPONENTS, '1', `${entry.name}: AW_QUALIFICATION_PUBLIC_COMPONENTS`);
    assert.equal(entry.env.ANTIGRAVITY_PUBLIC_AW, '0', `${entry.name}: ANTIGRAVITY_PUBLIC_AW`);
    assert.equal(entry.env.RUN_HOST_CHECKS, entry.matrix.clients === 'pi,claude' ? '1' : '0', `${entry.name}: RUN_HOST_CHECKS`);
    assert.equal(entry.env.AW_QUALIFICATION_CONCURRENCY, '2', `${entry.name}: AW_QUALIFICATION_CONCURRENCY`);
  }

  assert.equal(plan['qualify-ubuntu-extras'].enabled, true);
  assert.equal(plan['qualify-ubuntu-extras'].instances.length, 1);
  assert.equal(plan['qualify-ubuntu-extras'].instances[0].runsOn, 'ubuntu-24.04');
  assert.equal(plan['qualify-ubuntu-extras'].instances[0].timeoutMinutes, 180);
  assert.equal(plan['qualify-ubuntu-extras'].instances[0].env.AW_QUALIFICATION_PUBLIC_COMPONENTS, '1');
  assert.equal(plan['qualify-ubuntu-extras'].instances[0].env.AW_QUALIFICATION_CONCURRENCY, '2');

  const qualificationJobCount = plan['qualify-posix'].instances.length
    + plan['qualify-windows'].instances.length
    + plan['qualify-ubuntu-extras'].instances.length;
  assert.equal(qualificationJobCount, 15);

  assert.equal(plan['interface-probes'].enabled, false);

  const summarize = (simulated) => Object.fromEntries(
    Object.entries(simulated).map(([jobId, result]) => [
      jobId,
      {
        enabled: result.enabled,
        instances: result.instances.map((entry) => ({
          name: entry.name,
          uses: entry.uses,
          runsOn: entry.runsOn,
          timeoutMinutes: entry.timeoutMinutes,
          matrix: entry.matrix,
          env: entry.env,
          artifacts: entry.steps.filter((step) => step.enabled && step.artifactName).map((step) => step.artifactName),
        })),
      },
    ]),
  );

  const expectedFromDispatch = simulateWorkflow(workflow, {
    eventName: 'workflow_dispatch',
    inputs: { client: 'all', component_matrix: true },
  });
  const expectedFromLabel = simulateWorkflow(workflow, {
    eventName: 'pull_request',
    label: 'native-qualification-components',
  });
  assert.deepEqual(summarize(plan), summarize(expectedFromDispatch));
  assert.deepEqual(summarize(plan), summarize(expectedFromLabel));
});

test('pull_request label triggers preserve exact zero-regression behavior across unlabeled and all qualification labels', async () => {
  const workflow = parseYaml(await fs.readFile(WORKFLOW_URL, 'utf8'));

  for (const label of [null, 'bug', 'documentation']) {
    const plan = simulateWorkflow(workflow, { eventName: 'pull_request', label });
    for (const [jobId, result] of Object.entries(plan)) {
      assert.equal(result.enabled, false, `pull_request label=${label}: ${jobId} must not run`);
    }
  }

  const baseAll = simulateWorkflow(workflow, { eventName: 'pull_request', label: 'native-qualification' });
  assert.equal(baseAll['native-windows-job'].enabled, true);
  assert.equal(baseAll.candidate.enabled, true);
  assert.equal(baseAll['qualify-posix'].instances.length, 4);
  assert.equal(baseAll['qualify-windows'].instances.length, 2);
  assert.equal(baseAll['qualify-ubuntu-extras'].enabled, false);
  assert.equal(baseAll['interface-probes'].enabled, false);
  for (const entry of [...baseAll['qualify-posix'].instances, ...baseAll['qualify-windows'].instances]) {
    assert.equal(entry.matrix.clients, 'all');
    assert.equal(entry.timeoutMinutes, 60);
    assert.equal(entry.env.AW_QUALIFICATION_PUBLIC_COMPONENTS, '0');
    assert.equal(entry.env.RUN_HOST_CHECKS, '1');
  }

  const components = simulateWorkflow(workflow, { eventName: 'pull_request', label: 'native-qualification-components' });
  assert.equal(components['native-windows-job'].enabled, true);
  assert.equal(components.candidate.enabled, true);
  assert.equal(components['qualify-posix'].instances.length, 8);
  assert.equal(components['qualify-windows'].instances.length, 6);
  assert.equal(components['qualify-ubuntu-extras'].enabled, true);
  assert.equal(components['interface-probes'].enabled, false);
  for (const entry of [...components['qualify-posix'].instances, ...components['qualify-windows'].instances]) {
    assert.equal(entry.timeoutMinutes, 180);
    assert.equal(entry.env.AW_QUALIFICATION_PUBLIC_COMPONENTS, '1');
  }

  const interfaces = simulateWorkflow(workflow, { eventName: 'pull_request', label: 'native-qualification-interfaces' });
  assert.equal(interfaces['native-windows-job'].enabled, false);
  assert.equal(interfaces.candidate.enabled, true);
  assert.equal(interfaces['qualify-posix'].enabled, false);
  assert.equal(interfaces['qualify-windows'].enabled, false);
  assert.equal(interfaces['qualify-ubuntu-extras'].enabled, false);
  assert.equal(interfaces['interface-probes'].enabled, true);

  const copilot = simulateWorkflow(workflow, { eventName: 'pull_request', label: 'native-qualification-copilot' });
  assert.equal(copilot['native-windows-job'].enabled, true);
  assert.equal(copilot.candidate.enabled, true);
  assert.equal(copilot['qualify-posix'].instances.length, 4);
  assert.equal(copilot['qualify-windows'].instances.length, 2);
  assert.equal(copilot['qualify-ubuntu-extras'].enabled, false);
  assert.equal(copilot['interface-probes'].enabled, false);
  for (const entry of [...copilot['qualify-posix'].instances, ...copilot['qualify-windows'].instances]) {
    assert.equal(entry.matrix.clients, 'copilot');
    assert.equal(entry.timeoutMinutes, 60);
    assert.equal(entry.env.AW_QUALIFICATION_PUBLIC_COMPONENTS, '0');
    assert.equal(entry.env.RUN_HOST_CHECKS, '0');
  }

  const antigravityUser = simulateWorkflow(workflow, { eventName: 'pull_request', label: 'native-qualification-antigravity-user' });
  assert.equal(antigravityUser['native-windows-job'].enabled, true);
  assert.equal(antigravityUser.candidate.enabled, true);
  assert.equal(antigravityUser['qualify-posix'].instances.length, 4);
  assert.equal(antigravityUser['qualify-windows'].instances.length, 2);
  assert.equal(antigravityUser['qualify-ubuntu-extras'].enabled, false);
  assert.equal(antigravityUser['interface-probes'].enabled, false);
  for (const entry of [...antigravityUser['qualify-posix'].instances, ...antigravityUser['qualify-windows'].instances]) {
    assert.equal(entry.matrix.clients, 'antigravity-user');
    assert.equal(entry.env.ANTIGRAVITY_PUBLIC_AW, '0');
    assert.equal(entry.env.AW_QUALIFICATION_PUBLIC_COMPONENTS, '0');
  }

  const antigravityPublic = simulateWorkflow(workflow, { eventName: 'pull_request', label: 'native-qualification-antigravity-user-public' });
  assert.equal(antigravityPublic['qualify-posix'].instances.length, 4);
  assert.equal(antigravityPublic['qualify-windows'].instances.length, 2);
  for (const entry of [...antigravityPublic['qualify-posix'].instances, ...antigravityPublic['qualify-windows'].instances]) {
    assert.equal(entry.matrix.clients, 'antigravity-user');
    assert.equal(entry.env.ANTIGRAVITY_PUBLIC_AW, '1');
  }

  const antigravityWindows = simulateWorkflow(workflow, { eventName: 'pull_request', label: 'native-qualification-antigravity-user-windows' });
  assert.equal(antigravityWindows['native-windows-job'].enabled, true);
  assert.equal(antigravityWindows['qualify-posix'].enabled, false);
  assert.equal(antigravityWindows['qualify-windows'].instances.length, 2);

  const antigravityRemaining = simulateWorkflow(workflow, { eventName: 'pull_request', label: 'native-qualification-antigravity-user-remaining' });
  assert.deepEqual(antigravityRemaining['qualify-posix'].instances.map((entry) => entry.runsOn), ['macos-15']);
  assert.deepEqual(antigravityRemaining['qualify-windows'].instances.map((entry) => entry.runsOn), ['windows-2025', 'windows-11-arm']);
});

test('workflow_dispatch combinations preserve exact zero-regression behavior', async () => {
  const workflow = parseYaml(await fs.readFile(WORKFLOW_URL, 'utf8'));

  const defaults = simulateWorkflow(workflow, { eventName: 'workflow_dispatch' });
  assert.equal(defaults['native-windows-job'].enabled, true);
  assert.equal(defaults.candidate.enabled, true);
  assert.equal(defaults['qualify-posix'].instances.length, 4);
  assert.equal(defaults['qualify-windows'].instances.length, 2);
  assert.equal(defaults['qualify-ubuntu-extras'].enabled, false);
  assert.equal(defaults['interface-probes'].enabled, false);
  for (const entry of [...defaults['qualify-posix'].instances, ...defaults['qualify-windows'].instances]) {
    assert.equal(entry.matrix.clients, 'all');
    assert.equal(entry.timeoutMinutes, 60);
    assert.equal(entry.env.AW_QUALIFICATION_PUBLIC_COMPONENTS, '0');
  }

  const fullComponents = simulateWorkflow(workflow, {
    eventName: 'workflow_dispatch',
    inputs: { client: 'all', component_matrix: true },
  });
  assert.equal(fullComponents['native-windows-job'].enabled, true);
  assert.equal(fullComponents.candidate.enabled, true);
  assert.equal(fullComponents['qualify-posix'].instances.length, 8);
  assert.equal(fullComponents['qualify-windows'].instances.length, 6);
  assert.equal(fullComponents['qualify-ubuntu-extras'].enabled, true);
  assert.equal(fullComponents['interface-probes'].enabled, false);
  for (const entry of [...fullComponents['qualify-posix'].instances, ...fullComponents['qualify-windows'].instances]) {
    assert.equal(entry.timeoutMinutes, 180);
    assert.equal(entry.env.AW_QUALIFICATION_PUBLIC_COMPONENTS, '1');
  }

  const interfacesOnly = simulateWorkflow(workflow, {
    eventName: 'workflow_dispatch',
    inputs: { interfaces_only: true },
  });
  assert.equal(interfacesOnly['native-windows-job'].enabled, false);
  assert.equal(interfacesOnly.candidate.enabled, true);
  assert.equal(interfacesOnly['qualify-posix'].enabled, false);
  assert.equal(interfacesOnly['qualify-windows'].enabled, false);
  assert.equal(interfacesOnly['qualify-ubuntu-extras'].enabled, false);
  assert.equal(interfacesOnly['interface-probes'].enabled, true);

  const targetedHostAndClient = simulateWorkflow(workflow, {
    eventName: 'workflow_dispatch',
    inputs: {
      client: 'codex',
      component_matrix: true,
      hosts: 'windows-x64-and-macos-x64',
      qualification_concurrency: '1',
    },
  });
  assert.deepEqual(targetedHostAndClient['qualify-posix'].instances.map((entry) => [entry.runsOn, entry.matrix.clients]), [
    ['macos-15-intel', 'codex'],
  ]);
  assert.deepEqual(targetedHostAndClient['qualify-windows'].instances.map((entry) => [entry.runsOn, entry.matrix.clients]), [
    ['windows-2025', 'codex'],
  ]);
  assert.equal(targetedHostAndClient['qualify-ubuntu-extras'].enabled, false);
  for (const entry of [...targetedHostAndClient['qualify-posix'].instances, ...targetedHostAndClient['qualify-windows'].instances]) {
    assert.equal(entry.timeoutMinutes, 180);
    assert.equal(entry.env.AW_QUALIFICATION_PUBLIC_COMPONENTS, '1');
    assert.equal(entry.env.AW_QUALIFICATION_CONCURRENCY, '1');
  }

  const windowsOnlyHosts = simulateWorkflow(workflow, {
    eventName: 'workflow_dispatch',
    inputs: { client: 'all', component_matrix: true, hosts: 'windows-x64-and-arm64' },
  });
  assert.equal(windowsOnlyHosts['qualify-posix'].enabled, false);
  assert.equal(windowsOnlyHosts['qualify-windows'].instances.length, 6);
  assert.equal(windowsOnlyHosts['qualify-ubuntu-extras'].enabled, false);

  const antigravityPublicComponents = simulateWorkflow(workflow, {
    eventName: 'workflow_dispatch',
    inputs: { client: 'antigravity-user-public', component_matrix: true },
  });
  assert.equal(antigravityPublicComponents['qualify-posix'].instances.length, 4);
  assert.equal(antigravityPublicComponents['qualify-windows'].instances.length, 2);
  assert.equal(antigravityPublicComponents['qualify-ubuntu-extras'].enabled, false);
  for (const entry of [...antigravityPublicComponents['qualify-posix'].instances, ...antigravityPublicComponents['qualify-windows'].instances]) {
    assert.equal(entry.matrix.clients, 'antigravity-user');
    assert.equal(entry.timeoutMinutes, 180);
    assert.equal(entry.env.ANTIGRAVITY_PUBLIC_AW, '1');
    assert.equal(entry.env.AW_QUALIFICATION_PUBLIC_COMPONENTS, '1');
  }
});
