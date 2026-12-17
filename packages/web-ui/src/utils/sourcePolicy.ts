import type { CatalogSourceType, SourceMutationRequest, SourceStatusEntry } from '../types.ts';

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
