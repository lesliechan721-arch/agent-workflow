/**
 * Single source of truth for warm-path Catalog provider I/O observation hooks.
 * Kept in scripts/perf (rather than exported from packages/cli/src dist) so
 * cross-baseline A/B harnesses can safely wrap older build roots whose provider
 * bridges may not yet expose newer methods.
 */
export const CATALOG_PROVIDER_OBSERVATION_SPECS = Object.freeze([
  Object.freeze({ provider: 'path', method: 'resolve', bucket: 'path' }),
  Object.freeze({ provider: 'path', method: 'prepare', bucket: 'path' }),
  Object.freeze({ provider: 'git', method: 'resolve', bucket: 'git' }),
  Object.freeze({ provider: 'git', method: 'prepare', bucket: 'git' }),
  Object.freeze({ provider: 'git', method: 'probeRef', bucket: 'gitRefProbe' }),
]);

/**
 * Wraps every present provider I/O entry on the supplied provider bridges and
 * returns an idempotent restore function. Missing methods on older A/B baseline
 * builds are skipped safely without creating synthetic properties.
 */
export function observeCatalogProviderInvocations(providers, onInvoke) {
  const restorers = [];
  for (const spec of CATALOG_PROVIDER_OBSERVATION_SPECS) {
    const target = providers[spec.provider];
    if (!target || typeof target[spec.method] !== 'function') continue;
    const original = target[spec.method];
    target[spec.method] = function (...args) {
      onInvoke(spec);
      return Reflect.apply(original, this, args);
    };
    restorers.push(() => {
      target[spec.method] = original;
    });
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    for (let index = restorers.length - 1; index >= 0; index -= 1) {
      restorers[index]();
    }
  };
}
