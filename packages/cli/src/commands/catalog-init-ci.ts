import path from 'node:path';

import fs from 'fs-extra';
import { stringify } from 'yaml';

import { commandResult, type CommandResult, type Confirmation } from '../output/public-result.js';
import { assertRealFileParentWithinRoot, assertSafeFileMutationPath, atomicReplaceSafeFile } from '../utils/safe-fs.js';
import { isSafeReleaseTagPrefix, resolveCatalogPublicationTarget } from './catalog-publication-target.js';
import { resolveCatalogWorkspaceRoot } from './catalog-workspace-resolution.js';

const command = 'dev.catalog.init-ci';
const defaultTagPattern = 'release/catalog/v*';

export interface CatalogInitCiData {
  provider: 'github';
  workflowPath: string;
  workspaceWorkingDirectory: string | null;
  branch: string;
  tagPattern: string;
  action: 'created' | 'overwritten' | 'blocked';
  confirmation: Confirmation | null;
}

const checkWorkspace = [
  'aw dev catalog status --json',
  'for plugin in plugins/*; do',
  '  [ -f "$plugin/.agents-plugin/plugin.json" ] || continue',
  '  aw dev plugin validate "$plugin"',
  '  aw dev plugin test "$plugin"',
  '  aw dev plugin build "$plugin"',
  'done',
  'aw dev catalog build --force --yes',
  'aw dev catalog validate .aw/catalog',
].join('\n');

function workflow(data: CatalogInitCiData, cliVersion: string): string {
  const run = {
    shell: 'bash',
    ...(data.workspaceWorkingDirectory ? { 'working-directory': data.workspaceWorkingDirectory } : {}),
  };
  const setup = [
    { uses: 'actions/checkout@v6', with: { 'persist-credentials': false } },
    { uses: 'actions/setup-node@v6', with: { 'node-version': '22' } },
    { name: 'Install AW CLI', run: 'npm install --global "@lesliechan721/aw@$AW_CLI_VERSION"' },
    { name: 'Validate and build the Catalog Workspace', run: checkWorkspace },
  ];
  return stringify({
    name: 'Catalog',
    on: {
      pull_request: {},
      push: { branches: ['**'], tags: [data.tagPattern] },
      workflow_dispatch: { inputs: {
        dry_run: { description: 'Verify publication without pushing', type: 'boolean', default: true },
      } },
    },
    env: { AW_CLI_VERSION: cliVersion },
    jobs: {
      validate: {
        if: "github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref_type == 'branch' && github.ref_name == github.event.repository.default_branch)",
        'runs-on': 'ubuntu-latest',
        permissions: { contents: 'read' },
        defaults: { run },
        steps: setup,
      },
      publish: {
        if: "github.event_name == 'workflow_dispatch' || (github.event_name == 'push' && github.ref_type == 'tag')",
        'runs-on': 'ubuntu-latest',
        permissions: { contents: 'write' },
        concurrency: { group: 'aw-catalog-publish', 'cancel-in-progress': false },
        defaults: { run },
        steps: [
          ...setup,
          { name: 'Set temporary HTTPS authentication', run: [
            'cat > "$RUNNER_TEMP/aw-catalog-askpass" <<\'SH\'',
            '#!/bin/sh',
            'case "$1" in',
            "  *Username*) printf '%s\\n' x-access-token ;;",
            "  *Password*) printf '%s\\n' \"$GH_TOKEN\" ;;",
            '  *) exit 1 ;;',
            'esac',
            'SH',
            'chmod 700 "$RUNNER_TEMP/aw-catalog-askpass"',
            'echo "GIT_ASKPASS=$RUNNER_TEMP/aw-catalog-askpass" >> "$GITHUB_ENV"',
          ].join('\n') },
          { name: 'Publish the Catalog', env: {
            GH_TOKEN: '${{ github.token }}',
            RELEASE_TAG: '${{ github.ref_name }}',
            TAG_PUSH: "${{ github.event_name == 'push' && github.ref_type == 'tag' }}",
            DRY_RUN: '${{ inputs.dry_run }}',
            CATALOG_BRANCH: data.branch,
          }, run: [
            'args=(--branch "$CATALOG_BRANCH" --json)',
            'if [[ "$TAG_PUSH" == true ]]; then args+=(--expected-tag "$RELEASE_TAG"); fi',
            'if [[ "$DRY_RUN" == true ]]; then args+=(--dry-run); else args+=(--yes); fi',
            'aw dev catalog publish ci "${args[@]}"',
          ].join('\n') },
          { name: 'Remove temporary authentication', if: 'always()', run: 'rm -f "$RUNNER_TEMP/aw-catalog-askpass"' },
        ],
      },
    },
  }, { aliasDuplicateObjects: false });
}

export async function runCatalogInitCi(options: {
  cwd: string;
  workspaceRoot?: string;
  provider: string;
  branch?: string;
  tagPattern?: string;
  force?: boolean;
  yes?: boolean;
  cliVersion: string;
  env: NodeJS.ProcessEnv;
}): Promise<CommandResult<CatalogInitCiData>> {
  const invalid = (message: string) => commandResult<CatalogInitCiData>(command, {}, {
    status: 'failed', diagnostics: [{ code: 'invalidArguments', severity: 'error', message }],
  });
  if (options.provider !== 'github') return invalid('Use --provider github.');
  const tagPattern = options.tagPattern ?? defaultTagPattern;
  if (tagPattern !== 'v*'
    && !(tagPattern.endsWith('/v*') && isSafeReleaseTagPrefix(tagPattern.slice(0, -3)))) {
    return invalid('Use v* or a safe path prefix followed by /v* for --tag-pattern.');
  }

  const workspace = await resolveCatalogWorkspaceRoot({
    cwd: options.cwd, explicitRoot: options.workspaceRoot, mode: 'existing',
  });
  const target = await resolveCatalogPublicationTarget({
    workspaceRoot: workspace.workspaceRoot, branch: options.branch, env: options.env,
  });
  if (!target.branchValid) return invalid('Use a valid Git branch name for --branch.');

  const root = await fs.realpath(target.repositoryRoot ?? workspace.workspaceRoot);
  const relative = path.relative(root, await fs.realpath(workspace.workspaceRoot)).split(path.sep).join('/');
  if (relative && relative.split('/').some((part) => !part || part === '.' || part === '..'
    || part.startsWith('-') || /[\s\p{Cc}$`"'\\;|&<>*?[\]{}#~!(),:]/u.test(part))) {
    return invalid('The Catalog Workspace needs a safe relative path inside the Git repository.');
  }

  const workflowPath = path.join(root, '.github', 'workflows', 'catalog.yml');
  const safety = { filePath: workflowPath, allowedRoot: root, label: 'Catalog workflow' };
  const data: CatalogInitCiData = {
    provider: 'github', workflowPath, workspaceWorkingDirectory: relative || null,
    branch: target.branch, tagPattern, action: 'blocked', confirmation: null,
  };
  const blocked = (code: string, message: string) => commandResult(command, data, {
    status: 'blocked', diagnostics: [{ code, severity: 'error', message }],
  });

  try {
    await assertSafeFileMutationPath(safety);
  } catch {
    return blocked('ciWorkflowPathUnsafe', 'The workflow requires regular directories and a regular file within the selected root.');
  }
  const exists = await fs.pathExists(workflowPath);
  if (exists && !options.force) {
    return blocked('ciWorkflowAlreadyExists', 'The workflow already exists. Use --force --yes to overwrite it.');
  }
  if (exists) {
    data.confirmation = { required: true, provided: options.yes === true, effects: [{
      code: 'overwriteCiWorkflow', message: 'Replace the existing Catalog workflow.', impact: 'selected-scope',
    }] };
    if (!options.yes) return blocked('confirmationRequired', 'Repeat the command with --yes to confirm the listed effects.');
  }
  const content = workflow(data, options.cliVersion);
  try {
    if (exists) {
      await atomicReplaceSafeFile({ ...safety, content });
    } else {
      await assertSafeFileMutationPath({ ...safety, createParent: true });
      await assertRealFileParentWithinRoot(safety);
      await fs.writeFile(workflowPath, content, { flag: 'wx' });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return blocked('ciWorkflowAlreadyExists', 'The workflow already exists. Use --force --yes to overwrite it.');
    }
    return commandResult(command, data, { status: 'failed', diagnostics: [{
      code: 'ciWorkflowWriteFailed', severity: 'error', message: 'Could not write the Catalog workflow.',
    }] });
  }
  data.action = exists ? 'overwritten' : 'created';
  return commandResult(command, data, {
    diagnostics: target.repositoryRoot === null ? [{
      code: 'gitWorkspaceMissing', severity: 'warning', message: 'Run git init before committing and pushing the workflow.',
    }] : [],
  });
}
