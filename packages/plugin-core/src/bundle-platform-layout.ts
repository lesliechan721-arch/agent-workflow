import path from 'node:path';

import fs from 'fs-extra';

import { CATALOG_SHARED_PLATFORM_BUNDLE_CAPABILITY } from './aw-capabilities.js';
import type {
  CatalogManifestV7,
  NormalizedPluginManifest,
  PlatformTarget,
  PluginManifestSource,
} from './types.js';

export type CatalogBundleLayoutMode = 'legacy-expanded' | 'shared-platform';

export interface ResolvedBundlePlatformRoot {
  /** 实际资源根目录：存在平台覆盖目录时为 `<pluginRoot>/<platform>`，否则为 `<pluginRoot>` */
  readonly resourceRoot: string;
  /** 是否使用了平台专属覆盖子目录 */
  readonly isPlatformOverride: boolean;
  /** 静态 skills 目录（若 manifest.skills 声明，相对路径恒为 './skills'）；否则 undefined */
  readonly skillsRoot?: string;
  /** 静态 MCP 清单路径（按 manifest.mcpServers 实际声明的规范相对路径解析）；否则 undefined */
  readonly mcpConfigPath?: string;
}

function stripDotSlash(value: string): string {
  return value.startsWith('./') ? value.slice(2) : value;
}

export async function hasBundlePlatformOverride(
  pluginRoot: string,
  platform: PlatformTarget,
): Promise<boolean> {
  const overrideRoot = path.join(pluginRoot, platform);
  const stats = await fs.lstat(overrideRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!stats) return false;
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Invalid plugin bundle platform directory: expected a regular directory at ./${platform}.`);
  }
  return true;
}

/** 唯一权威解析器：所有 CLI、validator、qualification、release 脚本与插件合同测试复用 */
export async function resolveBundlePlatformRoot(
  pluginRoot: string,
  platform: PlatformTarget,
  manifest: Pick<PluginManifestSource | NormalizedPluginManifest, 'skills' | 'mcpServers'>,
): Promise<ResolvedBundlePlatformRoot> {
  const isPlatformOverride = await hasBundlePlatformOverride(pluginRoot, platform);
  const resourceRoot = isPlatformOverride ? path.join(pluginRoot, platform) : pluginRoot;
  return {
    resourceRoot,
    isPlatformOverride,
    ...(manifest.skills ? { skillsRoot: path.join(resourceRoot, stripDotSlash(manifest.skills)) } : {}),
    ...(manifest.mcpServers ? { mcpConfigPath: path.join(resourceRoot, stripDotSlash(manifest.mcpServers)) } : {}),
  };
}

/** 从 CatalogManifestV7 确定布局校验模式（单一真相源） */
export function resolveCatalogBundleLayoutMode(
  manifest: Pick<CatalogManifestV7, 'requires'>,
): CatalogBundleLayoutMode {
  const capabilities = manifest.requires?.aw?.capabilities ?? [];
  return capabilities.includes(CATALOG_SHARED_PLATFORM_BUNDLE_CAPABILITY)
    ? 'shared-platform'
    : 'legacy-expanded';
}
