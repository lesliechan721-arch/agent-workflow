import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CAPABILITY_TIERS } from '../commands/scripts/introspection/capability-tiers.mjs';
import { renderCandidatePoolFragment } from './lib/candidate-pool-render.mjs';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateCandidatePoolParams(params, id) {
  if (!isRecord(params)) {
    throw new Error(`Fragment "${id}" requires a params object.`);
  }
  if (typeof params.poolKey !== 'string' || !params.poolKey.trim()) {
    throw new Error(`Fragment "${id}" requires a non-empty string params.poolKey.`);
  }
  const poolKey = params.poolKey.trim();
  let fallbackPoolKey;
  if (params.fallbackPoolKey !== undefined) {
    if (typeof params.fallbackPoolKey !== 'string' || !params.fallbackPoolKey.trim()) {
      throw new Error(`Fragment "${id}" params.fallbackPoolKey must be a non-empty string when provided.`);
    }
    fallbackPoolKey = params.fallbackPoolKey.trim();
    if (fallbackPoolKey === poolKey) {
      throw new Error(`Fragment "${id}" params.fallbackPoolKey must differ from params.poolKey.`);
    }
  }
  if (typeof params.lead !== 'string' || !params.lead.trim()) {
    throw new Error(`Fragment "${id}" requires a non-empty string params.lead.`);
  }
  if (!CAPABILITY_TIERS.includes(params.targetTier)) {
    throw new Error(`Fragment "${id}" requires params.targetTier to be one of ${CAPABILITY_TIERS.join(', ')}.`);
  }
  if (params.indent !== undefined && (!Number.isInteger(params.indent) || params.indent < 0 || params.indent > 32)) {
    throw new Error(`Fragment "${id}" params.indent must be an integer between 0 and 32.`);
  }
  for (const field of ['poolLead', 'effortGuidance', 'roleSuffix', 'listPrefix', 'noneEnding']) {
    if (params[field] !== undefined && (typeof params[field] !== 'string' || !params[field].trim())) {
      throw new Error(`Fragment "${id}" params.${field} must be a non-empty string when provided.`);
    }
  }
  return {
    ...params,
    poolKey,
    ...(fallbackPoolKey !== undefined ? { fallbackPoolKey } : {}),
  };
}

export function renderFragments(request) {
  if (!isRecord(request) || request.schemaVersion !== 1) {
    throw new Error('ArtifactFragmentRenderRequestV1 (schemaVersion: 1) is required.');
  }
  if (typeof request.platform !== 'string' || !request.platform.trim()) {
    throw new Error('ArtifactFragmentRenderRequestV1 requires a valid platform.');
  }
  const capabilities = request.platformCapabilities;
  if (
    !isRecord(capabilities)
    || capabilities.schemaVersion !== 3
    || capabilities.platform !== request.platform
    || (request.scope !== undefined && capabilities.scope !== request.scope)
    || !isRecord(capabilities.features)
  ) {
    throw new Error('ArtifactFragmentRenderRequestV1 requires matching platformCapabilities v3.');
  }
  if (!Array.isArray(request.requests)) {
    throw new Error('ArtifactFragmentRenderRequestV1 requires a requests array.');
  }

  const allowExternal = capabilities.features['skill.managed-commands']?.status === 'supported';

  const fragments = {};
  for (const item of request.requests) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) {
      throw new Error('Each fragment request item must have a non-empty id.');
    }
    if (item.provider !== 'candidate-pool') {
      throw new Error(`Unsupported fragment provider "${String(item.provider)}" for fragment "${item.id}".`);
    }
    const params = validateCandidatePoolParams(item.params, item.id);
    const configValues = isRecord(item.configValues) ? item.configValues : {};
    const primaryPool = configValues[params.poolKey];
    const usesFallback = primaryPool === undefined && params.fallbackPoolKey !== undefined;
    const effectivePoolKey = usesFallback ? params.fallbackPoolKey : params.poolKey;
    const pool = usesFallback ? configValues[params.fallbackPoolKey] : primaryPool;
    const text = renderCandidatePoolFragment({
      allowExternal,
      pool,
      params,
      poolPath: effectivePoolKey,
    });
    fragments[item.id] = { text };
  }

  return {
    schemaVersion: 1,
    fragments,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const response = renderFragments(request);
    process.stdout.write(`${JSON.stringify(response)}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
