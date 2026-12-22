import type { CatalogSourceType, SourceMutationRequest, SourceRemoteEntry, SourceStatusEntry } from '../types.ts';

export function sourceEditPolicy(source: SourceStatusEntry): { type: CatalogSourceType; ref: string } {
  const config = source.configuration;
  // Keep the existing local-folder fallback for untyped responses.
  const type: string | undefined = config?.type;
  const isPath = type === 'path' || type === 'local' || Boolean(config?.path && !config.url);
  return {
    type: isPath ? 'path' : 'git',
    ref: config?.refPolicy?.type === 'explicit' ? (config.refPolicy.ref ?? '') : '',
  };
}

export function sourceRefPatch(previous: string, input: string): Pick<SourceMutationRequest, 'ref' | 'defaultRef'> {
  const ref = input.trim();
  if (ref === previous) return {};
  return ref ? { ref } : { defaultRef: true };
}

export function getSourceActiveIdentity(src: SourceStatusEntry | undefined): string {
  if (!src) return '';
  return JSON.stringify({
    identity: src.configuredSourceIdentity,
    configuration: src.configuration,
    snapshotDigest: src.active?.snapshotDigest ?? null,
    manifestDigest: src.active?.manifestDigest ?? null,
    resolvedCommit: src.active?.resolvedCommit ?? null,
    requestedRef: src.active?.requestedRef ?? null,
    activatedAt: src.active?.activatedAt ?? null,
    catalogVersion: src.catalogVersion ?? null,
    configMatchesActive: src.configMatchesActive ?? null,
  });
}

export function hasSourceUpdate(
  src: SourceStatusEntry,
  remoteEntry: SourceRemoteEntry | undefined,
): boolean {
  if (src.configMatchesActive === false) return true;
  if (!remoteEntry || remoteEntry.checked === false) return false;
  const candidate = remoteEntry.candidate;
  if (candidate && !src.active) {
    return true;
  }

  let comparedIdentity = false;
  if (candidate?.snapshotDigest && src.active?.snapshotDigest) {
    comparedIdentity = true;
    if (candidate.snapshotDigest !== src.active.snapshotDigest) return true;
  }
  if (candidate?.manifestDigest && src.active?.manifestDigest) {
    comparedIdentity = true;
    if (candidate.manifestDigest !== src.active.manifestDigest) return true;
  }
  if (candidate?.resolvedCommit && src.active?.resolvedCommit) {
    comparedIdentity = true;
    if (candidate.resolvedCommit !== src.active.resolvedCommit) return true;
  }
  if (comparedIdentity) {
    return false;
  }

  const changes = remoteEntry.impact?.changes;
  if (
    changes
    && ((changes.added?.length ?? 0) > 0
      || (changes.changed?.length ?? 0) > 0
      || (changes.removed?.length ?? 0) > 0)
  ) {
    return true;
  }
  if (
    candidate?.catalogVersion
    && src.catalogVersion
    && candidate.catalogVersion !== src.catalogVersion
  ) {
    return true;
  }
  return false;
}
