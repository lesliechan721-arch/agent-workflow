import fs from 'node:fs';
import path from 'node:path';

import { BaseSequencer } from 'vitest/node';

export const shardCounts = { win32: 6, darwin: 2, linux: 2 };

function validateInitialSeconds(values, count, field) {
  if (!Array.isArray(values) || values.length !== count
    || [...values].some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error(`Expected ${field} to contain ${count} finite non-negative numbers.`);
  }
}

export function validateShardInitialSeconds(profiles) {
  if (profiles === undefined) return;
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) {
    throw new Error('Expected shardInitialSeconds to be a platform map.');
  }
  for (const [platform, counts] of Object.entries(profiles)) {
    if (!Object.hasOwn(shardCounts, platform) || !counts || typeof counts !== 'object' || Array.isArray(counts)) {
      throw new Error(`Expected shardInitialSeconds.${platform} to map a supported platform to shard counts.`);
    }
    for (const [key, values] of Object.entries(counts)) {
      if (!/^[1-9]\d*$/u.test(key)) throw new Error(`Invalid shardInitialSeconds.${platform} shard count: ${key}`);
      validateInitialSeconds(values, Number(key), `shardInitialSeconds.${platform}[${key}]`);
    }
  }
}

const durations = JSON.parse(fs.readFileSync(new URL('./integration-durations.json', import.meta.url), 'utf8'));

validateShardInitialSeconds(durations.shardInitialSeconds);

// Use the discovered files as the source of coverage. Timing data only controls
// placement, so new and renamed tests cannot disappear from CI.
export function partitionByDuration(files, count, root, seconds, initialShardSeconds) {
  if (initialShardSeconds !== undefined) validateInitialSeconds(initialShardSeconds, count, 'initialShardSeconds');
  const known = Object.values(seconds).sort((a, b) => a - b);
  const fallback = known[Math.floor(known.length / 2)] ?? 1;
  const entries = files.map((spec) => {
    const name = path.relative(root, spec.moduleId).replaceAll('\\', '/');
    return { spec, name, seconds: seconds[name] ?? fallback };
  }).sort((a, b) => b.seconds - a.seconds || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const shards = Array.from({ length: count }, (_, index) => ({ files: [], seconds: initialShardSeconds?.[index] ?? 0 }));
  for (const entry of entries) {
    const target = shards.reduce((best, shard) => shard.seconds < best.seconds ? shard : best);
    target.files.push(entry.spec);
    target.seconds += entry.seconds;
  }
  return shards.map((shard) => shard.files);
}

export default class IntegrationSequencer extends BaseSequencer {
  async shard(files) {
    const platform = process.env.AW_TEST_SHARD_PLATFORM || process.platform;
    const seconds = durations.seconds[platform];
    if (!Object.hasOwn(durations.seconds, platform)) throw new Error(`No integration timing profile for ${platform}. Use win32, darwin or linux.`);
    if (files.some((spec) => spec.project.name !== 'integration')) {
      throw new Error('The duration sequencer requires --project integration.');
    }
    const { count, index } = this.ctx.config.shard;
    const initial = durations.shardInitialSeconds?.[platform]?.[count];
    return partitionByDuration(files, count, this.ctx.config.root, seconds, initial)[index - 1];
  }
}
