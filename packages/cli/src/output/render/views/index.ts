import type { CommandResult } from '../../public-result.js';
import { isPublicResultCommandId, type PublicResultCommandId } from '../../public-command-ids.js';
import { renderResultDocument, type ViewProjector } from '../document.js';
import { normalizeRenderOptions, type RenderOptions } from '../style.js';
import { fallbackView } from './fallback.js';
import { lifecycleView, pluginStatusView, pluginListView, pluginShowView } from './lifecycle.js';
import { proxyResultView } from './proxy.js';
import { hostConfigRecoveryView, targetsView } from './targets.js';
import { configView } from './config.js';
import { sourcesView, cacheView } from './sources-cache.js';
import { commandsView, selfView, updateView, helpView, versionView } from './commands-self.js';
import { devGuideView, devView, pluginGuideView } from './dev.js';

const views: Record<PublicResultCommandId, ViewProjector> = {
  'plugin.install': lifecycleView,
  'plugin.remove': lifecycleView,
  'plugin.sync': lifecycleView,
  'plugin.status': pluginStatusView,
  'plugin.list': pluginListView,
  'plugin.show': pluginShowView,
  'plugin.guide': pluginGuideView,
  'dev.guide': devGuideView,
  'proxy.show': proxyResultView,
  'proxy.set': proxyResultView,
  'proxy.unset': proxyResultView,
  'target.list': targetsView,
  'target.recover-config': hostConfigRecoveryView,
  'target.set': targetsView,
  'target.exclude': targetsView,
  'target.include': targetsView,
  'config.profile.copy': configView,
  'config.profile.diff': configView,
  'config.profile.update': configView,
  'config.profile.list': configView,
  'config.profile.show': configView,
  'config.profile.save': configView,
  'config.profile.edit': configView,
  'config.profile.apply': configView,
  'config.profile.prune': configView,
  'config.profile.delete': configView,
  'plugin.config.schema': configView,
  'plugin.config.get': configView,
  'plugin.config.set': configView,
  'plugin.config.patch': configView,
  'plugin.config.unset': configView,
  'plugin.config.reset': configView,
  'plugin.config.purge': configView,
  'plugin.config.apply': configView,
  'plugin.config.suggestions': configView,
  'source.status': sourcesView,
  'source.add': sourcesView,
  'source.update': sourcesView,
  'source.remove': sourcesView,
  'source.sync': sourcesView,
  'cache.status': cacheView,
  'cache.prune': cacheView,
  'command.list': commandsView,
  'command.show': commandsView,
  'command.package.sync': commandsView,
  'command.package.remove': commandsView,
  'self.describe': selfView,
  'self.check': selfView,
  'self.update.check': updateView,
  'self.update.config': updateView,
  'self.update.apply': updateView,
  'dev.plugin.capabilities': devView,
  'dev.plugin.requirements': devView,
  'dev.plugin.create': devView,
  'dev.plugin.validate': devView,
  'dev.plugin.test': devView,
  'dev.plugin.build': devView,
  'dev.plugin.remove': devView,
  'dev.plugin.status': devView,
  'dev.skill.create': devView,
  'dev.skill.export': devView,
  'dev.skill.validate': devView,
  'dev.review.inspect': devView,
  'dev.review.prepare': devView,
  'dev.eval.materialize': devView,
  'dev.catalog.create': devView,
  'dev.catalog.version': devView,
  'dev.catalog.build': devView,
  'dev.catalog.validate': devView,
  'dev.catalog.status': devView,
  'dev.catalog.init-ci': devView,
  'dev.catalog.publish.ci': devView,
  'dev.catalog.publish.plan': devView,
  'dev.catalog.publish.apply': devView,
  'dev.source.activate': devView,
  'dev.source.sync': devView,
  'dev.source.status': devView,
  'dev.source.deactivate': devView,
  help: helpView,
  version: versionView,
};

export function renderPublicResult(result: CommandResult<object>, options: boolean | Partial<RenderOptions> = false): string {
  const resolved = normalizeRenderOptions(options);
  const projector = isPublicResultCommandId(result.command) ? views[result.command] : fallbackView;
  return renderResultDocument(result, projector(result, resolved), resolved);
}
