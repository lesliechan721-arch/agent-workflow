import { TARGET_DISPLAY_NAMES } from '../i18n/messages.js';
import type { ActiveWorkContextRef, Diagnostic, HostConfigRevealFolderRequest, RootTargetStatus } from '../types.js';

export interface HostConfigFile {
  code: 'hostConfigInvalid';
  target: HostConfigRevealFolderRequest['target'];
  scope: HostConfigRevealFolderRequest['scope'];
  path: string;
}

function nativeTarget(value: string | undefined): value is HostConfigFile['target'] {
  return !!value && value !== 'generic' && Object.hasOwn(TARGET_DISPLAY_NAMES, value);
}

export function hostConfigFile({ code, subject, detail }: Diagnostic): HostConfigFile | undefined {
  const { target, scope } = subject ?? {};
  if (code !== 'hostConfigInvalid' || !nativeTarget(target) || !scope || !detail?.path) return;
  return { code, target, scope, path: detail.path };
}

// The shared status view omits optional provider evidence present on CLI receipts.
type Assessment = NonNullable<RootTargetStatus['own']> & { alignment?: { issues?: readonly Diagnostic[] } };

export function hostConfigFiles(diagnostics: readonly Diagnostic[], roots: readonly RootTargetStatus[] = []) {
  const files = new Map<string, HostConfigFile & { diagnostic: Diagnostic; key: string }>();
  function collect(items: readonly Diagnostic[]) {
    for (const diagnostic of items) {
      const file = hostConfigFile(diagnostic);
      if (!file) continue;
      const key = JSON.stringify([file.target, file.scope, file.path]);
      if (!files.has(key)) files.set(key, { ...file, diagnostic, key });
    }
  }
  function collectAssessment(assessment?: Assessment | null) {
    if (assessment?.alignment?.issues) collect(assessment.alignment.issues);
  }
  collect(diagnostics);
  for (const root of roots) {
    collectAssessment(root.own);
    for (const dependency of root.dependencies ?? []) {
      if (dependency.kind === 'bound') collectAssessment(dependency.assessment);
      else collect([dependency.diagnostic]);
    }
  }
  return [...files.values()];
}

export function hostConfigLocation({ target, scope, path: expectedPath }: HostConfigFile,
  context: ActiveWorkContextRef): HostConfigRevealFolderRequest | undefined {
  if (context !== 'user') return { target, scope, expectedPath, context: 'project', projectRoot: context.projectRoot };
  if (scope === 'user') return { target, scope, expectedPath, context: 'user' };
}
