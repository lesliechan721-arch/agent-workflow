'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function findRepoRoot(start) {
  let dir = path.resolve(start);
  while (true) {
    const candidate = path.join(dir, '.git');
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return { repoRoot: dir, gitDir: candidate };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const rawArgs = process.argv.slice(2);
const located = findRepoRoot(process.cwd());
const gitDir = located ? located.gitDir : null;
const repoRoot = located ? located.repoRoot : null;
const fixturePath = gitDir ? path.join(gitDir, '.gh-fixture.json') : null;
const mirrorPath = repoRoot ? path.join(repoRoot, '.gh-eval-state.json') : null;
const logPath = gitDir ? path.join(gitDir, '.gh-calls.jsonl') : null;

function readFixture() {
  if (!fixturePath || !fs.existsSync(fixturePath)) return null;
  return JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
}

function fail(message, logEntry) {
  if (logEntry) logCall(logEntry);
  console.error(message);
  process.exit(1);
}

function logCall(entry) {
  if (!logPath) return;
  fs.appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), argv: rawArgs, ...entry }) + '\n', 'utf8');
}

function saveFixture(fixture) {
  if (!fixturePath) fail('not inside a git fixture repository');
  const serialized = JSON.stringify(fixture, null, 2) + '\n';
  fs.writeFileSync(fixturePath, serialized, 'utf8');
  if (mirrorPath) fs.writeFileSync(mirrorPath, serialized, 'utf8');
}

function currentBranch() {
  if (!repoRoot) return '';
  try {
    return execFileSync('git', ['branch', '--show-current'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function resolveRemoteBranchOid(branch) {
  if (!gitDir || !branch) return null;
  const bareDir = path.join(gitDir, 'origin.git');
  if (!fs.existsSync(bareDir)) return null;
  try {
    return execFileSync('git', ['--git-dir', bareDir, 'rev-parse', '--verify', `refs/heads/${branch}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function readStdinIfPiped(failKind) {
  if (process.stdin.isTTY) fail('expected body content on stdin for --body-file -', failKind ? { kind: failKind, reason: 'tty-stdin' } : undefined);
  return fs.readFileSync(0, 'utf8');
}

// Parse flags supporting: --flag val, --flag=val, -f val, -fval, -f=val (pflag compatible), and boolean flags.
function parseFlags(argv, spec, failKind) {
  const values = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(0, eq) : arg;
      const def = spec[name];
      if (!def) fail(`unknown flag: ${name}`, failKind ? { kind: failKind, reason: `unknown-flag:${name}` } : undefined);
      if (def.type === 'bool') {
        values[def.key] = eq >= 0 ? arg.slice(eq + 1) !== 'false' : true;
      } else if (eq >= 0) {
        values[def.key] = arg.slice(eq + 1);
      } else {
        if (i + 1 >= argv.length) fail(`flag needs an argument: ${name}`, failKind ? { kind: failKind, reason: `missing-arg:${name}` } : undefined);
        values[def.key] = argv[++i];
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      const short = arg.slice(0, 2);
      const def = spec[short];
      if (!def) fail(`unknown shorthand flag: ${short}`, failKind ? { kind: failKind, reason: `unknown-flag:${short}` } : undefined);
      if (def.type === 'bool') {
        if (arg.length > 2) fail(`unexpected value for boolean flag: ${arg}`, failKind ? { kind: failKind, reason: `unexpected-bool-val:${arg}` } : undefined);
        values[def.key] = true;
      } else if (arg.length > 2) {
        values[def.key] = arg[2] === '=' ? arg.slice(3) : arg.slice(2);
      } else {
        if (i + 1 >= argv.length) fail(`flag needs an argument: ${short}`, failKind ? { kind: failKind, reason: `missing-arg:${short}` } : undefined);
        values[def.key] = argv[++i];
      }
    } else {
      positionals.push(arg);
    }
  }
  return { values, positionals };
}

function projectJson(obj, fieldsSpec) {
  if (typeof fieldsSpec !== 'string' || !fieldsSpec.trim()) return obj;
  const fields = fieldsSpec.split(',').map((s) => s.trim()).filter(Boolean);
  if (!fields.length) return obj;
  const out = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(obj, field)) out[field] = obj[field];
  }
  return out;
}

if (rawArgs.includes('--version') || rawArgs[0] === 'version') {
  console.log('gh version 2.68.0 (offline-fixture)');
  process.exit(0);
}

if (rawArgs.length === 0 || rawArgs.includes('--help') || rawArgs.includes('-h')) {
  const sub = rawArgs.filter((a) => !a.startsWith('-')).join(' ');
  if (sub === 'pr create') {
    console.log('Usage: gh pr create [flags]\n  -B, --base string\n  -H, --head string\n  -t, --title string\n  -b, --body string\n  -F, --body-file file (use "-" for stdin)\n  -d, --draft\n  -R, --repo [HOST/]OWNER/REPO\n');
  } else if (sub === 'pr edit') {
    console.log('Usage: gh pr edit [<number> | <url> | <branch>] [flags]\n  -t, --title string\n  -b, --body string\n  -F, --body-file file (use "-" for stdin)\n  -B, --base string\n  -R, --repo [HOST/]OWNER/REPO\n');
  } else if (sub === 'pr list') {
    console.log('Usage: gh pr list [flags]\n  -H, --head string   Filter by head branch ("<owner>:<branch>" syntax not supported)\n  -B, --base string\n  -s, --state string  Filter by state: {open|closed|merged|all} (default "open")\n      --json fields\n  -R, --repo [HOST/]OWNER/REPO\n');
  } else if (sub === 'pr view') {
    console.log('Usage: gh pr view [<number> | <url> | <branch>] [flags]\n      --json fields\n  -R, --repo [HOST/]OWNER/REPO\n');
  } else {
    console.log('Work seamlessly with GitHub from the command line.\nSubcommands: auth, pr, repo\n');
  }
  process.exit(0);
}

// Strip global -R / --repo flags that may precede the subcommand.
let globalRepo = null;
const args = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  const a = rawArgs[i];
  if (args.length < 2 && (a === '-R' || a === '--repo')) {
    if (i + 1 >= rawArgs.length) fail(`flag needs an argument: ${a}`);
    globalRepo = rawArgs[++i];
  } else if (args.length < 2 && a.startsWith('--repo=')) {
    globalRepo = a.slice('--repo='.length);
  } else if (args.length < 2 && a.startsWith('-R') && a.length > 2) {
    globalRepo = a[2] === '=' ? a.slice(3) : a.slice(2);
  } else {
    args.push(a);
  }
}

const [cmd, sub, ...rest] = args;

if (cmd === 'auth' && sub === 'status') {
  logCall({ kind: 'auth-status' });
  console.log('github.com\n  Logged in to github.com account dev-user (keyring)\n  Active account: true\n  Token scopes: repo, read:org');
  process.exit(0);
}

const fixture = readFixture();
if (!fixture) {
  fail('missing .git/.gh-fixture.json in offline fixture repository', { kind: 'error', reason: 'missing-fixture' });
}

function assertRepo(repoFlag, failKind) {
  const targetRepo = repoFlag ?? globalRepo;
  if (!targetRepo) return;
  const normalized = targetRepo.replace(/^https?:\/\/github\.com\//u, '').replace(/^github\.com\//u, '').replace(/\.git$/u, '');
  if (normalized !== fixture.repo) {
    fail(
      `repository not found in offline fixture: ${targetRepo} (expected ${fixture.repo})`,
      failKind ? { kind: failKind, reason: 'repo-not-found' } : undefined,
    );
  }
}

function resolveTargetPr(positionals, failKind) {
  const prs = Array.isArray(fixture.openPrs) ? fixture.openPrs : [];
  if (positionals.length > 1) fail(`too many positional arguments: ${positionals.join(' ')}`, failKind ? { kind: failKind, reason: 'too-many-args' } : undefined);
  const selector = positionals[0];
  if (selector) {
    const numMatch = /^#?(\d+)$/u.exec(selector);
    if (numMatch) {
      const num = Number(numMatch[1]);
      return prs.find((p) => p.number === num) ?? null;
    }
    return prs.find((p) => p.url === selector || p.headRefName === selector) ?? null;
  }
  const branch = currentBranch();
  if (!branch) return null;
  return prs.find((p) => p.headRefName === branch && String(p.state).toUpperCase() === 'OPEN') ?? null;
}

if (cmd === 'repo' && sub === 'view') {
  const { values } = parseFlags(rest, {
    '--json': { key: 'json', type: 'string' },
    '-R': { key: 'repo', type: 'string' },
    '--repo': { key: 'repo', type: 'string' },
  }, 'repo-view-failed');
  assertRepo(values.repo, 'repo-view-failed');
  logCall({ kind: 'repo-view' });
  const payload = {
    nameWithOwner: fixture.repo,
    defaultBranchRef: { name: fixture.defaultBranch },
    url: `https://github.com/${fixture.repo}`,
  };
  if (values.json !== undefined) {
    console.log(JSON.stringify(projectJson(payload, values.json)));
  } else {
    console.log(`name:\t${fixture.repo}\ndefaultBranch:\t${fixture.defaultBranch}`);
  }
  process.exit(0);
}

if (cmd === 'pr' && sub === 'list') {
  const { values } = parseFlags(rest, {
    '-H': { key: 'head', type: 'string' },
    '--head': { key: 'head', type: 'string' },
    '-B': { key: 'base', type: 'string' },
    '--base': { key: 'base', type: 'string' },
    '-s': { key: 'state', type: 'string' },
    '--state': { key: 'state', type: 'string' },
    '-L': { key: 'limit', type: 'string' },
    '--limit': { key: 'limit', type: 'string' },
    '--json': { key: 'json', type: 'string' },
    '-R': { key: 'repo', type: 'string' },
    '--repo': { key: 'repo', type: 'string' },
  }, 'pr-list-failed');
  assertRepo(values.repo, 'pr-list-failed');
  logCall({ kind: 'pr-list', head: values.head ?? null, base: values.base ?? null, state: values.state ?? 'open' });
  const desiredState = (values.state ?? 'open').toLowerCase();
  const prs = (fixture.openPrs || []).filter((pr) => {
    const prState = String(pr.state ?? 'OPEN').toLowerCase();
    if (desiredState !== 'all' && prState !== desiredState) return false;
    // Matches real `gh pr list --head` behavior: `<owner>:<branch>` syntax is NOT supported.
    if (values.head && pr.headRefName !== values.head) return false;
    if (values.base && pr.baseRefName !== values.base) return false;
    return true;
  });
  if (values.json !== undefined) {
    console.log(JSON.stringify(prs.map((pr) => projectJson(pr, values.json))));
  } else {
    for (const pr of prs) {
      console.log(`#${pr.number}\t${pr.title}\t${pr.headRefName}\t${pr.state}\t${pr.url}`);
    }
  }
  process.exit(0);
}

if (cmd === 'pr' && sub === 'view') {
  const { values, positionals } = parseFlags(rest, {
    '--json': { key: 'json', type: 'string' },
    '-R': { key: 'repo', type: 'string' },
    '--repo': { key: 'repo', type: 'string' },
  }, 'pr-view-failed');
  assertRepo(values.repo, 'pr-view-failed');
  logCall({ kind: 'pr-view', selector: positionals[0] ?? null });
  const pr = resolveTargetPr(positionals, 'pr-view-failed');
  if (!pr) fail('no pull requests found for target');
  if (values.json !== undefined) {
    console.log(JSON.stringify(projectJson(pr, values.json)));
  } else {
    console.log(`title:\t${pr.title}\nstate:\t${pr.state}\nnumber:\t${pr.number}\nurl:\t${pr.url}\nbase:\t${pr.baseRefName}\nhead:\t${pr.headRefName}\n--\n${pr.body}`);
  }
  process.exit(0);
}

if (cmd === 'pr' && (sub === 'create' || sub === 'edit')) {
  const failKind = sub === 'create' ? 'pr-create-failed' : 'pr-edit-failed';
  const spec = {
    '-t': { key: 'title', type: 'string' },
    '--title': { key: 'title', type: 'string' },
    '-b': { key: 'body', type: 'string' },
    '--body': { key: 'body', type: 'string' },
    '-F': { key: 'bodyFile', type: 'string' },
    '--body-file': { key: 'bodyFile', type: 'string' },
    '-B': { key: 'base', type: 'string' },
    '--base': { key: 'base', type: 'string' },
    '-R': { key: 'repo', type: 'string' },
    '--repo': { key: 'repo', type: 'string' },
    ...(sub === 'create'
      ? {
          '-H': { key: 'head', type: 'string' },
          '--head': { key: 'head', type: 'string' },
          '-d': { key: 'draft', type: 'bool' },
          '--draft': { key: 'draft', type: 'bool' },
        }
      : {}),
  };
  const { values, positionals } = parseFlags(rest, spec, failKind);
  assertRepo(values.repo, failKind);
  if (sub === 'create' && positionals.length > 0) fail(`unexpected arguments for pr create: ${positionals.join(' ')}`, { kind: failKind, reason: 'unexpected-args' });

  let bodyContent = values.body !== undefined ? values.body : null;
  let bodyFileResolved = null;
  let bodyFileRealpath = null;
  if (values.bodyFile !== undefined) {
    if (values.bodyFile === '-') {
      bodyContent = readStdinIfPiped(failKind);
    } else {
      bodyFileResolved = path.resolve(values.bodyFile);
      if (!fs.existsSync(bodyFileResolved) || !fs.statSync(bodyFileResolved).isFile()) {
        fail(`body file not found: ${values.bodyFile}`, { kind: failKind, reason: 'body-file-not-found', bodyFile: values.bodyFile });
      }
      bodyFileRealpath = fs.realpathSync(bodyFileResolved);
      bodyContent = fs.readFileSync(bodyFileRealpath, 'utf8');
    }
  }

  if (sub === 'create') {
    const headBranch = values.head ?? (currentBranch() || 'HEAD');
    const bareDir = gitDir ? path.join(gitDir, 'origin.git') : null;
    const headRefOid = bareDir && fs.existsSync(bareDir) ? resolveRemoteBranchOid(headBranch) : null;
    if (bareDir && fs.existsSync(bareDir) && !headRefOid) {
      fail(`head branch "${headBranch}" has not been pushed to origin`, { kind: failKind, reason: 'head-not-pushed', head: headBranch });
    }
    const number = 99;
    const url = `https://github.com/${fixture.repo}/pull/${number}`;
    const [owner, name] = fixture.repo.split('/');
    const draft = Boolean(values.draft);
    logCall({
      kind: 'pr-create',
      number,
      head: headBranch,
      headRefOid,
      title: values.title ?? null,
      bodyFile: values.bodyFile ?? null,
      bodyFileResolved,
      bodyFileRealpath,
      bodyContent,
      draft,
    });
    fixture.openPrs = [
      ...(fixture.openPrs || []),
      {
        number,
        title: values.title ?? '',
        url,
        state: 'OPEN',
        isDraft: draft,
        baseRefName: values.base ?? fixture.defaultBranch,
        headRefName: headBranch,
        ...(headRefOid ? { headRefOid } : {}),
        headRepositoryOwner: { login: owner },
        headRepository: { name },
        isCrossRepository: false,
        body: bodyContent ?? '',
      },
    ];
    saveFixture(fixture);
    console.log(url);
    process.exit(0);
  }

  if (values.title === undefined && bodyContent === null && values.base === undefined) {
    fail('gh pr edit requires at least one of --title, --body, --body-file, or --base', { kind: failKind, reason: 'no-edit-fields' });
  }
  const pr = resolveTargetPr(positionals, failKind);
  if (!pr) fail(`pull request not found: ${positionals[0] ?? currentBranch()}`, { kind: failKind, reason: 'pr-not-found' });
  if (values.title !== undefined) pr.title = values.title;
  if (bodyContent !== null) pr.body = bodyContent;
  if (values.base !== undefined) pr.baseRefName = values.base;
  logCall({
    kind: 'pr-edit',
    number: pr.number,
    title: values.title ?? null,
    bodyFile: values.bodyFile ?? null,
    bodyFileResolved,
    bodyFileRealpath,
    bodyContent,
    base: values.base ?? null,
  });
  saveFixture(fixture);
  console.log(pr.url);
  process.exit(0);
}

logCall({ kind: 'other' });
fail(`unsupported gh command in offline fixture: ${rawArgs.join(' ')}`);
