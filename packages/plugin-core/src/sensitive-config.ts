import fs from 'node:fs/promises';
import path from 'node:path';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

type Layer = {
  fields: Record<string, unknown>;
  definitions: Record<string, unknown>;
  dependencies: string[];
};

// Inspect supplied values even when an invalid nested declaration prevents compilation.
// Check every branch: a discriminator error must not mask a sensitive override.
export function hasSensitiveConfigValue(
  schema: unknown,
  value: unknown,
  layer?: Layer,
  providers?: ReadonlyMap<string, Layer>,
  visited = new Set<object>(),
): boolean {
  if (!schema || typeof schema !== 'object' || visited.has(schema)) return false;
  visited.add(schema);
  const field = record(schema);
  if (field.sensitive === true) return true;
  if (typeof field.$ref === 'string' && layer) {
    const match = /^([a-z0-9-]+)?#\/(?:config\/)?definitions\/([^/]+)$/u.exec(field.$ref);
    if (match) {
      const [, name, key] = match;
      const owner = !name ? layer : layer.dependencies.includes(name) ? providers?.get(name) : undefined;
      if (owner && Object.hasOwn(owner.definitions, key!) &&
          hasSensitiveConfigValue(owner.definitions[key!], value, owner, providers, visited)) return true;
    }
  }
  if (Array.isArray(value))
    return value.some(item => hasSensitiveConfigValue(field.items, item, layer, providers));
  const variants = record(field.variants);
  const branches = [field, ...Object.values(record(variants.cases)), variants.otherwise];
  return Object.entries(record(value)).some(([key, child]) =>
    branches.some(branch => {
      const properties = record(record(branch).properties);
      return Object.hasOwn(properties, key) && hasSensitiveConfigValue(properties[key], child, layer, providers);
    }) || hasSensitiveConfigValue(field.additionalProperties, child, layer, providers));
}

export async function hasSensitivePluginOverrides(root: string, platform: string, input: unknown): Promise<boolean> {
  const layers = new Map<string, Layer>();
  const common = new Map<string, Layer>();
  const pending = new Set(Object.keys(record(input)));
  for (const name of pending) {
    if (!/^[a-z0-9][a-z0-9-]*$/u.test(name)) continue;
    const file = path.join(root, 'plugins', name, '.agents-plugin', 'plugin.json');
    let manifest: Record<string, unknown>;
    try {
      if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) throw new Error('Invalid manifest path.');
      manifest = record(JSON.parse(await fs.readFile(file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const config = record(manifest.config);
    const layer = record(record(config.platforms)[platform]);
    const dependencies = Array.isArray(manifest.dependencies)
      ? manifest.dependencies.filter((key): key is string => typeof key === 'string') : [];
    for (const dep of dependencies) pending.add(dep);
    const fields = record(config.fields);
    const definitions = record(config.definitions);
    common.set(name, { fields, definitions, dependencies });
    layers.set(name, { fields: { ...fields, ...record(layer.fields) },
      definitions: { ...definitions, ...record(layer.definitions) }, dependencies });
  }
  return Object.entries(record(input)).some(([name, values]) => {
    const layer = layers.get(name);
    return layer && hasSensitiveConfigValue({ properties: layer.fields }, values, layer, common);
  });
}
