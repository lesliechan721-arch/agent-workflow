import { getMessages } from '../../i18n/messages.ts';
import type { UiLocale } from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';

export function needsRepair(plugin: PluginSummaryView) {
  if (!plugin.installedAny) return false;
  return plugin.targetResults.some(r => ['damaged', 'blocked', 'action-required', 'unconfirmed', 'not-installed'].includes(r.summary))
    || (!plugin.targetResults.length && plugin.blockerCodes.length > 0)
    || ['configDrifted', 'damaged', 'uninstalled'].includes(plugin.commandEntry?.state ?? '');
}

export function attentionSummary(items: readonly PluginSummaryView[], unreadable: boolean) {
  const plugins = items.filter(p => p.cleanup !== 'retired-from-source' && p.installedAny && (p.hasOwnUpdate || needsRepair(p)));
  const cleanup = items.filter(p => p.cleanup);
  const issues = items.filter(p => p.cleanup || needsRepair(p)).length + Number(unreadable);
  const upgrades = plugins.filter(p => p.hasOwnUpdate).length;
  const byId = new Map(items.map(p => [p.item.pluginId, p]));
  const groups = new Map<PluginSummaryView, PluginSummaryView[]>();
  for (const plugin of plugins) {
    const owner = !plugin.installedInProject && !plugin.installedInUser && plugin.requiredBy.length
      ? plugin.requiredBy.map(id => byId.get(id)).find(p => p?.installedAny && !p.cleanup) : undefined;
    const main = owner || plugin;
    if (!groups.has(main)) groups.set(main, []);
    if (owner) groups.get(main)!.push(plugin);
  }
  return { plugins, cleanup, groups, issues, upgrades, unreadable };
}

export type Attention = ReturnType<typeof attentionSummary>;

export function updateSummary(locale: UiLocale, sources: number, { upgrades, issues }: Attention) {
  return getMessages(locale).updateSummary.replace('{sources}', String(sources))
    .replace('{plugins}', String(upgrades)).replace('{issues}', String(issues));
}
