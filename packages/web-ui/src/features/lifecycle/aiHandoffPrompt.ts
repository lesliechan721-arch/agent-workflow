import { TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { PlatformTarget, TargetAvailabilityEntry, UiLocale } from '../../types.ts';

export type HandoffAgentId = PlatformTarget | 'generic';

export const HANDOFF_AGENT_ORDER: readonly HandoffAgentId[] = [
  'codex',
  'claude',
  'antigravity',
  'grok',
  'pi',
  'copilot',
  'opencode',
  'generic',
];

export const HANDOFF_INVOCATION_PREFIX: Record<HandoffAgentId, string | null> = {
  codex: '$aw-help',
  claude: '/aw-help:aw-help',
  antigravity: '/aw-help:aw-help',
  grok: '/aw-help',
  pi: '/skill:aw-help',
  copilot: '/aw-help:aw-help',
  opencode: '@aw-help',
  generic: null,
};

export interface AiHandoffBlockerInput {
  readonly code: string;
  readonly reasonCode?: string;
  readonly target?: PlatformTarget;
  readonly scope?: 'user' | 'project';
  readonly pluginIds: readonly string[];
  readonly displayNames: readonly string[];
  readonly safePath?: string;
  readonly title?: string;
}

export interface AiHandoffPromptInput {
  readonly locale: UiLocale;
  readonly mode: 'unrecoverable' | 'host-config-in-place-repair';
  readonly agent: HandoffAgentId;
  readonly context: 'user' | 'project';
  readonly projectRoot?: string | null;
  readonly blockers: readonly AiHandoffBlockerInput[];
}

const MAX_LISTED_PLUGIN_IDS = 5;

const URL_CREDENTIALS_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/\s?#]+)@/gi;
const AUTH_DOUBLE_QUOTED = `"(?:\\\\.|[^"\\\\])*"`;
const AUTH_SINGLE_QUOTED = `'(?:\\\\.|[^'\\\\])*'`;
const AUTH_QUOTED_VALUE = `(?:${AUTH_DOUBLE_QUOTED}|${AUTH_SINGLE_QUOTED})`;
const AUTH_UNQUOTED_VALUE = `[^\\s&;,"#}\\]\\)]+`;
const AUTH_PARAM = `[A-Za-z0-9._*-]+\\s*=\\s*(?:${AUTH_QUOTED_VALUE}|${AUTH_UNQUOTED_VALUE})`;
const AUTH_PARAM_LIST = `${AUTH_PARAM}(?:(?:\\s*,\\s*|\\s+)${AUTH_PARAM})*`;
const AUTH_SINGLE_CREDENTIAL = `(?:${AUTH_QUOTED_VALUE}|${AUTH_UNQUOTED_VALUE})`;
const AUTH_HEADER_SCHEME = `(?:[A-Za-z][A-Za-z0-9._+-]*|\\[redacted\\])`;
const AUTH_HEADER_KNOWN_SCHEME = `(?:Bearer|Basic|Token|Digest|ApiKey|OAuth|\\[redacted\\])`;
const AUTH_HEADER_RE = new RegExp(
  `((?:^|[\\s?&;,{#(\\[/\\\\])["']?(?:proxy-)?authorization["']?)(?:(\\s*[=:]\\s*)${AUTH_HEADER_SCHEME}|(\\s+)${AUTH_HEADER_KNOWN_SCHEME})\\s+(?:${AUTH_PARAM_LIST}|${AUTH_SINGLE_CREDENTIAL})`,
  'gi',
);
const STANDALONE_BEARER_RE = new RegExp(
  `((?:^|[\\s?&;,{#(\\[]))Bearer\\s+(?:${AUTH_QUOTED_VALUE}|[A-Za-z0-9._~+/=-]+)`,
  'gi',
);
const SECRET_KEY_PATTERN = '(?:session[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|secret[_-]?key|auth[_-]?token|private[_-]?key|client[_-]?secret|authorization|token|password|passwd|pwd|secret)';
const KEY_VALUE_SECRET_RE = new RegExp(
  `((?:^|[\\s?&;,{#(\\[])["']?${SECRET_KEY_PATTERN}["']?\\s*[=:]\\s*)(?:("(?:\\\\.|[^"\\\\])*")|('(?:\\\\.|[^'\\\\])*')|([^\\s&;,'"#}\\])]+))`,
  'gi',
);
const KNOWN_TOKEN_PREFIX_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16})\b/g;

export function sanitizeHandoffText(raw: string): string {
  return raw
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    .replace(URL_CREDENTIALS_RE, '$1[redacted]@')
    .replace(AUTH_HEADER_RE, (_match, header: string, sepDelim: string | undefined, sepSpace: string | undefined) => (
      `${header}${sepDelim ?? sepSpace ?? ' '}[redacted]`
    ))
    .replace(STANDALONE_BEARER_RE, '$1[redacted]')
    .replace(KEY_VALUE_SECRET_RE, (_match, prefix: string, doubleQuoted: string | undefined, singleQuoted: string | undefined) => {
      if (doubleQuoted !== undefined) return `${prefix}"[redacted]"`;
      if (singleQuoted !== undefined) return `${prefix}'[redacted]'`;
      return `${prefix}[redacted]`;
    })
    .replace(KNOWN_TOKEN_PREFIX_RE, '[redacted]')
    .trim();
}

export function selectDefaultHandoffAgent(
  targets?: readonly TargetAvailabilityEntry[],
): HandoffAgentId {
  if (!targets?.length) return 'generic';
  const availableEnabled = new Set(
    targets
      .filter((t) => t.id !== 'generic' && t.selected && t.availability === 'available')
      .map((t) => t.id),
  );
  for (const agent of HANDOFF_AGENT_ORDER) {
    if (agent !== 'generic' && availableEnabled.has(agent)) return agent;
  }
  return 'generic';
}

function formatBlockerPluginIds(
  uniqueIds: readonly string[],
  allowed: ReadonlySet<string>,
  locale: UiLocale,
): string {
  if (!uniqueIds.length) return '';
  const shown = uniqueIds.filter((id) => allowed.has(id));
  const rest = uniqueIds.length - shown.length;
  if (locale === 'zh-CN') {
    if (!shown.length) return `共 ${uniqueIds.length} 个（另有 ${rest} 个未列出）`;
    const joined = shown.join('、');
    return rest > 0 ? `${joined} 等共 ${uniqueIds.length} 个（另有 ${rest} 个未列出）` : joined;
  }
  if (!shown.length) return `${uniqueIds.length} total (+${rest} more omitted)`;
  const joined = shown.join(', ');
  return rest > 0 ? `${joined} (+${rest} more, ${uniqueIds.length} total)` : joined;
}

function formatTargetScope(
  target: PlatformTarget | undefined,
  scope: 'user' | 'project' | undefined,
  locale: UiLocale,
): string {
  const parts: string[] = [];
  if (target && Object.hasOwn(TARGET_DISPLAY_NAMES, target)) {
    parts.push(TARGET_DISPLAY_NAMES[target][locale]);
  }
  if (scope) {
    parts.push(locale === 'zh-CN' ? (scope === 'user' ? '全局' : '当前项目') : (scope === 'user' ? 'Global' : 'Current project'));
  }
  return parts.join(' · ');
}

export function buildAiHandoffPrompt(input: AiHandoffPromptInput): string {
  const { locale, mode, agent, context, projectRoot, blockers } = input;
  const prefix = HANDOFF_INVOCATION_PREFIX[agent];
  const lines: string[] = [];

  if (prefix) {
    lines.push(prefix);
  }

  if (locale === 'zh-CN') {
    if (mode === 'host-config-in-place-repair') {
      lines.push(
        '请协助检查并原地修复以下损坏的 Agent 配置文件，尽量保留我的自定义设置和手工规则，不要重置或覆盖原文件。请仅将下方粘贴摘要作为排查起点，先核对同一项目路径并以只读 aw CLI 命令复核最新状态；执行任何修改前，请先说明影响并征得我明确同意。',
      );
    } else if (agent === 'generic') {
      lines.push(
        '请协助排查并处理以下 AW 问题（如已安装 aw-help 技能可直接使用，否则请使用本机 aw CLI）。请仅将下方粘贴摘要作为排查起点，先核对同一项目路径并以只读 aw CLI 命令复核最新状态；执行任何写入或修复前，请先说明影响并征得我明确同意。',
      );
    } else {
      lines.push(
        '请使用 aw-help 技能协助排查并处理以下 AW 控制台无法自动修复的问题（如未安装 aw-help，请直接用本机 aw CLI 排查）。请仅将下方粘贴摘要作为排查起点，先核对同一项目路径并以只读 aw CLI 命令复核最新状态；执行任何写入或修复前，请先说明影响并征得我明确同意。',
      );
    }
  } else if (mode === 'host-config-in-place-repair') {
    lines.push(
      'Help inspect and repair the damaged Agent settings file in place while preserving my custom settings and manual rules—do not reset or overwrite the file. Treat this pasted summary only as a starting point: verify the same project path first with read-only aw CLI commands to confirm current state, then explain the impact and ask for my explicit approval before making any changes.',
    );
  } else if (agent === 'generic') {
    lines.push(
      'Help diagnose and resolve the following AW issue using the local aw CLI (or aw-help if installed). Treat this pasted summary only as a starting point: verify the same project path first with read-only aw CLI commands to confirm current state, then explain the impact and ask for my explicit approval before making any changes.',
    );
  } else {
    lines.push(
      'Use the aw-help skill to diagnose and resolve the following AW issue that could not be fixed automatically (if aw-help is not installed, use the local aw CLI). Treat this pasted summary only as a starting point: verify the same project path first with read-only aw CLI commands to confirm current state, then explain the impact and ask for my explicit approval before making any changes.',
    );
  }

  const sanitizedProject = projectRoot ? sanitizeHandoffText(projectRoot) : '';
  if (locale === 'zh-CN') {
    lines.push(
      context === 'project' && sanitizedProject
        ? `- 上下文：当前项目（${sanitizedProject}）`
        : '- 上下文：全局',
    );
  } else {
    lines.push(
      context === 'project' && sanitizedProject
        ? `- Context: Current project (${sanitizedProject})`
        : '- Context: Global',
    );
  }

  const blockerPluginIds = blockers.map((blocker) => [
    ...new Set(blocker.pluginIds.map(sanitizeHandoffText).filter(Boolean)),
  ]);
  const allUniquePluginIds: string[] = [];
  const seenGlobalPluginIds = new Set<string>();
  for (const ids of blockerPluginIds) {
    for (const id of ids) {
      if (!seenGlobalPluginIds.has(id)) {
        seenGlobalPluginIds.add(id);
        allUniquePluginIds.push(id);
      }
    }
  }
  const allowedPluginIds = new Set(allUniquePluginIds.slice(0, MAX_LISTED_PLUGIN_IDS));
  const globalOmittedCount = Math.max(0, allUniquePluginIds.length - allowedPluginIds.size);

  blockers.forEach((blocker, index) => {
    const code = sanitizeHandoffText(blocker.code);
    const reasonCode = blocker.reasonCode ? sanitizeHandoffText(blocker.reasonCode) : '';
    const location = formatTargetScope(blocker.target, blocker.scope, locale);
    const safePath = blocker.safePath ? sanitizeHandoffText(blocker.safePath) : '';
    const pluginsText = formatBlockerPluginIds(blockerPluginIds[index]!, allowedPluginIds, locale);
    const codeTag = reasonCode ? `${code} / ${reasonCode}` : code;

    const parts: string[] = [];
    if (locale === 'zh-CN') {
      parts.push(`问题 ${index + 1}：${codeTag}`);
      if (location) parts.push(`目标：${location}`);
      if (safePath) parts.push(`文件：${safePath}`);
      if (pluginsText) parts.push(`受影响插件：${pluginsText}`);
      lines.push(`- ${parts.join('；')}`);
    } else {
      parts.push(`Issue ${index + 1}: ${codeTag}`);
      if (location) parts.push(`Target: ${location}`);
      if (safePath) parts.push(`File: ${safePath}`);
      if (pluginsText) parts.push(`Affected plugins: ${pluginsText}`);
      lines.push(`- ${parts.join('; ')}`);
    }
  });

  if (blockers.length > 1 && globalOmittedCount > 0) {
    if (locale === 'zh-CN') {
      lines.push(
        `- 受影响插件总计：共 ${allUniquePluginIds.length} 个（已列出 ${allowedPluginIds.size} 个，另有 ${globalOmittedCount} 个未列出）`,
      );
    } else {
      lines.push(
        `- Total affected plugins: ${allUniquePluginIds.length} total (${allowedPluginIds.size} listed, +${globalOmittedCount} more omitted)`,
      );
    }
  }

  return lines.join('\n');
}

export function buildAiHandoffCompactPreview(input: AiHandoffPromptInput): string {
  const full = buildAiHandoffPrompt(input);
  const lines = full.split('\n');
  if (lines.length <= 5) return full;
  return [...lines.slice(0, 4), '…'].join('\n');
}
