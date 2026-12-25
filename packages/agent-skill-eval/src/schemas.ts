import fs from 'node:fs';

export type SchemaName = 'judge' | 'compare' | 'simulated-user';

// The source schemas sit beside src/, while the published copies sit inside dist/.
const directory = new URL(import.meta.url.endsWith('.ts') ? '../schemas/' : './schemas/', import.meta.url);
function load(name: SchemaName): Record<string, unknown> {
  return Object.freeze(JSON.parse(fs.readFileSync(new URL(name + '-output.schema.json', directory), 'utf8')));
}

const schemas = Object.freeze({
  judge: load('judge'),
  compare: load('compare'),
  'simulated-user': load('simulated-user'),
});

export function outputSchema(name: SchemaName): Record<string, unknown> {
  return structuredClone(schemas[name]);
}
