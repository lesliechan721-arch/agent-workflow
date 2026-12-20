import { stripVTControlCharacters } from 'node:util';
import {
  STANDARD_EFFORT_GRADIENT,
  validateEffortBounds,
} from '../../commands/scripts/introspection/effort-policy.mjs';

const SAFE_INLINE_TOKEN = /^[A-Za-z0-9._:@/*+-]+$/u;
const OSC_PATTERN = /(?:\u001b\]|\u009d)(?:(?!\u001b\\)[^\u0007\u009c])*(?:\u0007|\u009c|\u001b\\|$)/gu;
const STANDARD_EFFORT_SET = new Set(STANDARD_EFFORT_GRADIENT);

function canonicalEffortToken(value) {
  const lower = value.toLowerCase();
  return STANDARD_EFFORT_SET.has(lower) ? lower : value;
}

export function formatCodeValue(value, prefix = '') {
  const text = String(value).trim();
  if (SAFE_INLINE_TOKEN.test(text)) return `\`${prefix}${text}\``;
  return `\`${prefix}${JSON.stringify(text)
    .replaceAll('|', '\\u007c')
    .replaceAll('`', '\\u0060')
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')}\``;
}

export function escapeTableText(value) {
  return stripVTControlCharacters(String(value).replace(OSC_PATTERN, ''))
    .replace(/\r\n?|\n/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .trim()
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\\', '&#92;')
    .replaceAll('|', '&#124;')
    .replaceAll('`', '&#96;');
}

export function formatSetCell(values) {
  if (!Array.isArray(values)) return '—';
  if (values.length === 0) return '无独立强度';
  return values.map((value) => formatCodeValue(value)).join(', ');
}

function checkedBounds(entry, path) {
  const { valid, bounds } = validateEffortBounds(entry);
  if (!valid) throw new Error(`${path}: minEffort must not exceed maxEffort.`);
  return bounds;
}

export function hasEffortBounds(entry) {
  const { bounds } = validateEffortBounds(entry);
  return Boolean(bounds.minEffort || bounds.maxEffort);
}

export function isSingleLockedEffort(entry) {
  const { valid, bounds: { minEffort, maxEffort } } = validateEffortBounds(entry);
  return valid
    && minEffort !== undefined
    && maxEffort !== undefined
    && canonicalEffortToken(minEffort) === canonicalEffortToken(maxEffort);
}

export function formatEffortBoundsCell(entry, path = 'model') {
  const { minEffort, maxEffort } = checkedBounds(entry, path);
  if (!minEffort && !maxEffort) return '—';
  if (!maxEffort) return formatCodeValue(minEffort, '>=');
  if (!minEffort) return formatCodeValue(maxEffort, '<=');
  if (minEffort === maxEffort) return formatCodeValue(minEffort);
  if (canonicalEffortToken(minEffort) === canonicalEffortToken(maxEffort)) {
    return formatCodeValue(canonicalEffortToken(minEffort));
  }
  return formatCodeValue(`${minEffort}..${maxEffort}`);
}

function visibleText(value) {
  return typeof value === 'string' ? escapeTableText(value) : '';
}

export function renderCandidateTable(candidates, { inheritedEffortRows, pathPrefix = '' } = {}) {
  const hasBounds = candidates.some((entry, index) => hasEffortBounds(entry) || inheritedEffortRows?.has(index));
  const hasUseWhen = candidates.some(({ useWhen }) => Boolean(visibleText(useWhen)));
  const columns = ['#', 'executor', 'model'];
  if (hasBounds) columns.push('effort');
  if (hasUseWhen) columns.push('useWhen');

  const rows = candidates.map((entry, index) => {
    const { executor = 'native', model, useWhen } = entry;
    const cells = [index + 1, formatCodeValue(executor), model === undefined ? '—' : formatCodeValue(model)];
    if (hasBounds) {
      cells.push(
        hasEffortBounds(entry)
          ? formatEffortBoundsCell(entry, `${pathPrefix}candidates[${index}]`)
          : inheritedEffortRows?.has(index) ? '继承画像' : '—',
      );
    }
    if (hasUseWhen) cells.push(visibleText(useWhen) || '—');
    return cells;
  });

  return [columns, columns.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
}

export function projectPoolForPlatform(pool, { allowExternal = false, pathPrefix = '' } = {}) {
  if (!pool || !Array.isArray(pool.candidates) || pool.candidates.length === 0) return undefined;
  if (allowExternal) return pool;
  const candidates = pool.candidates.filter((entry, index) => {
    // Check the original row before projection drops entries and renumbers the table.
    checkedBounds(entry, `${pathPrefix}candidates[${index}]`);
    return (entry.executor ?? 'native') === 'native';
  });
  const hasOverride = candidates.some(
    (entry) =>
      entry.model !== undefined
      || hasEffortBounds(entry)
      || Boolean(visibleText(entry.useWhen)),
  );
  if (!hasOverride) return undefined;
  return { scope: candidates.length < pool.candidates.length ? 'prefer' : pool.scope, candidates };
}

export function renderCandidatePoolFragment({ allowExternal = false, pool, params, poolPath } = {}) {
  const pathPrefix = poolPath ? `${poolPath}.` : '';
  const effectivePool = projectPoolForPlatform(pool, { allowExternal, pathPrefix });
  const prefix = params.listPrefix ?? '';
  const suffix = params.roleSuffix ? `；${params.roleSuffix}` : '';
  const indentPrefix = params.indent ? ' '.repeat(params.indent) : '';

  const tier = `目标档位：\`${params.targetTier}\``;
  const locked = effectivePool?.scope === 'strict'
    && effectivePool.candidates.every((entry) => isSingleLockedEffort(entry));
  const guidance = locked ? '' : `轻重微调：${params.effortGuidance ?? '按任务轻重在基线上最多调整一档'}`;

  if (!effectivePool) {
    return `${prefix}通过 \`spawn-subagent\` ${params.lead}（${tier}；${guidance}${suffix}）${params.noneEnding ?? '：'}`;
  }

  const filterClause = effectivePool.candidates.some(({ useWhen }) => Boolean(visibleText(useWhen))) ? '、按 `useWhen` 匹配' : '';
  const table = renderCandidateTable(effectivePool.candidates, { pathPrefix });
  const indentedTable = indentPrefix ? table.replace(/^/gmu, indentPrefix) : table;
  const poolLead = params.poolLead ?? params.lead;
  const isPrefer = effectivePool.scope === 'prefer';

  const header = isPrefer
    ? `${prefix}通过 \`spawn-subagent\` 按以下候选池${poolLead}（\`scope: prefer\`，优先池内${filterClause}、缺口回落基座${suffix}）：`
    : `${prefix}通过 \`spawn-subagent\` 从以下候选池${poolLead}（\`scope: strict\`，仅限池内${filterClause}${suffix}）：`;

  const notes = guidance ? `${tier}。${guidance}。` : `${tier}。`;
  return [header, indentedTable, indentPrefix + notes].join('\n\n');
}
