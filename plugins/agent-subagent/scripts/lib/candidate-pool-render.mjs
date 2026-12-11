const SAFE_INLINE_TOKEN = /^[A-Za-z0-9._:@/*+-]+$/u;

export function formatCodeValue(value) {
  const text = String(value).trim();
  if (SAFE_INLINE_TOKEN.test(text)) return `\`${text}\``;
  return `\`${JSON.stringify(text)
    .replaceAll('|', '\\u007c')
    .replaceAll('`', '\\u0060')
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')}\``;
}

export function escapeTableText(value) {
  return String(value)
    .trim()
    .replace(/\r\n?|\n/gu, ' ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\\', '&#92;')
    .replaceAll('|', '&#124;')
    .replaceAll('`', '&#96;');
}

export function formatSetCell(values) {
  if (!Array.isArray(values)) return '—';
  if (values.length === 0) return '`none`';
  return values.map((value) => formatCodeValue(value)).join(', ');
}

export function renderCandidateTable(candidates) {
  const hasTiers = candidates.some(({ tiers }) => Array.isArray(tiers) && tiers.length > 0);
  const hasEfforts = candidates.some(({ efforts }) => Array.isArray(efforts) && efforts.length > 0);
  const hasUseWhen = candidates.some(({ useWhen }) => Boolean(useWhen?.trim()));
  const columns = ['#', 'executor', 'model'];
  if (hasTiers) columns.push('tiers');
  if (hasEfforts) columns.push('efforts');
  if (hasUseWhen) columns.push('useWhen');

  const rows = candidates.map(({ executor = 'native', model, tiers, efforts, useWhen }, index) => {
    const cells = [index + 1, formatCodeValue(executor), model === undefined ? '—' : formatCodeValue(model)];
    if (hasTiers) cells.push(formatSetCell(tiers));
    if (hasEfforts) cells.push(formatSetCell(efforts));
    if (hasUseWhen) cells.push(useWhen?.trim() ? escapeTableText(useWhen) : '—');
    return cells;
  });

  return [columns, columns.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
}

export function projectPoolForPlatform(pool, { allowExternal = false } = {}) {
  if (!pool || !Array.isArray(pool.candidates) || pool.candidates.length === 0) return undefined;
  if (allowExternal) return pool;
  const candidates = pool.candidates.filter(({ executor = 'native' }) => executor === 'native');
  const hasOverride = candidates.some(
    ({ model, tiers, efforts, useWhen }) =>
      model !== undefined
      || (Array.isArray(tiers) && tiers.length > 0)
      || (Array.isArray(efforts) && efforts.length > 0)
      || Boolean(useWhen?.trim()),
  );
  if (!hasOverride) return undefined;
  return { scope: candidates.length < pool.candidates.length ? 'prefer' : pool.scope, candidates };
}

function buildFilterClause(candidates) {
  const hasTiers = candidates.some(({ tiers }) => Array.isArray(tiers) && tiers.length > 0);
  const hasUseWhen = candidates.some(({ useWhen }) => Boolean(useWhen?.trim()));
  if (hasTiers && hasUseWhen) return '、按 `tiers` 与 `useWhen` 匹配';
  if (hasTiers) return '、按 `tiers` 匹配';
  if (hasUseWhen) return '、按 `useWhen` 匹配';
  return '';
}

function needsTierGuidance(candidates, isPrefer) {
  return isPrefer
    || candidates.some(({ model }) => !model?.trim())
    || candidates.some(({ tiers }) => Array.isArray(tiers) && tiers.length > 0)
    || candidates.some(({ efforts }) => !Array.isArray(efforts) || efforts.length === 0);
}

export function renderCandidatePoolFragment({ allowExternal = false, pool, params }) {
  const effectivePool = projectPoolForPlatform(pool, { allowExternal });
  const prefix = params.listPrefix ?? '';
  const suffix = params.roleSuffix ? `；${params.roleSuffix}` : '';
  const indentPrefix = params.indent ? ' '.repeat(params.indent) : '';

  if (!effectivePool) {
    return `${prefix}通过 \`spawn-subagent\` ${params.lead}（${params.defaultGuidance}${suffix}）${params.noneEnding ?? '：'}`;
  }

  const filterClause = buildFilterClause(effectivePool.candidates);
  const table = renderCandidateTable(effectivePool.candidates);
  const indentedTable = indentPrefix ? table.replace(/^/gmu, indentPrefix) : table;
  const poolLead = params.poolLead ?? params.lead;
  const isPrefer = effectivePool.scope === 'prefer';
  const hasMultiEffort = effectivePool.candidates.some(({ efforts }) => Array.isArray(efforts) && efforts.length > 1);

  const header = isPrefer
    ? `${prefix}通过 \`spawn-subagent\` 按以下候选池${poolLead}（\`scope: prefer\`，优先池内${filterClause}、缺口回落基座${suffix}）：`
    : `${prefix}通过 \`spawn-subagent\` 从以下候选池${poolLead}（\`scope: strict\`，仅限池内${filterClause}${suffix}）：`;

  const notes = [];
  const showTierGuidance = needsTierGuidance(effectivePool.candidates, isPrefer);
  const hasExternalCandidate = effectivePool.candidates.some(({ executor = 'native' }) => executor !== 'native');
  if (showTierGuidance) {
    notes.push(`目标档位：${params.defaultGuidance}。`);
  }
  if (hasMultiEffort) {
    notes.push(`多选强度：${params.effortGuidance ?? '按本轮任务相对轻重自选'}。`);
  }
  if (!showTierGuidance && hasExternalCandidate) {
    notes.push(`回落档位：${params.defaultGuidance}（仅因禁外发或全局仅原生剥离池内外部项回落时生效）。`);
  }

  const blocks = [header, indentedTable];
  if (notes.length > 0) {
    blocks.push(`${indentPrefix}${notes.join('')}`);
  }
  return blocks.join('\n\n');
}
