import fs from 'node:fs/promises';
import path from 'node:path';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

type Profile = {
  fields: Record<string, unknown>;
  definitions: Record<string, unknown>;
  dependencies: string[];
};

// Inspect supplied values even when an invalid nested declaration prevents compilation.
// Check every branch: a discriminator error must not mask a sensitive override.
export function hasSensitiveConfigValue(
  schema: unknown,
  value: unknown,
  profile?: Profile,
  providers?: ReadonlyMap<string, Profile>,
  visited = new Set<object>(),
): boolean {
  if (!schema || typeof schema !== 'object' || visited.has(schema)) return false;
  visited.add(schema);
  const field = record(schema);
  if (field.sensitive === true) return true;
  if (typeof field.$ref === 'string' && profile) {
    const match = /^([a-z0-9-]+)?#\/(?:config\/)?definitions\/([^/]+)$/u.exec(field.$ref);
    if (match) {
      const [, name, key] = match;
      const owner = !name ? profile : profile.dependencies.includes(name) ? providers?.get(name) : undefined;
      if (owner && Object.hasOwn(owner.definitions, key!) &&
          hasSensitiveConfigValue(owner.definitions[key!], value, owner, providers, visited)) return true;
    }
  }
  if (Array.isArray(value))
    return value.some(item => hasSensitiveConfigValue(field.items, item, profile, providers));
  const variants = record(field.variants);
  const branches = [field, ...Object.values(record(variants.cases)), variants.otherwise];
  return Object.entries(record(value)).some(([key, child]) =>
    branches.some(branch => {
      const properties = record(record(branch).properties);
      return Object.hasOwn(properties, key) && hasSensitiveConfigValue(properties[key], child, profile, providers);
    }) || hasSensitiveConfigValue(field.additionalProperties, child, profile, providers));
}

export async function hasSensitivePluginOverrides(root: string, platform: string, input: unknown): Promise<boolean> {
  const profiles = new Map<string, Profile>();
  const common = new Map<string, Profile>();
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
    profiles.set(name, { fields: { ...fields, ...record(layer.fields) },
      definitions: { ...definitions, ...record(layer.definitions) }, dependencies });
  }
  return Object.entries(record(input)).some(([name, values]) => {
    const profile = profiles.get(name);
    return profile && hasSensitiveConfigValue({ properties: profile.fields }, values, profile, common);
  });
}
