import fs from 'node:fs/promises'
import path from 'node:path'

import type { PluginLocaleTag } from './generated/plugin-manifest-v4.js'
import { getConfigSourceFacts } from './plugin-config-source-facts.js'
import { resolveCanonicalRuntimeSourceIdentity } from './runtime-export-source.js'
import type { NormalizedPluginManifest, PlatformTarget, PluginConfigCompiledDefinition, PluginManifestSource } from './types.js'

export type { PluginLocaleTag }
export type PluginI18nDeclaration = NonNullable<PluginManifestSource['i18n']>
type Label = { title?: string; description?: string }
type Variant = { properties?: Record<string, ConfigNodeTranslation> }

export interface ConfigNodeTranslation extends Label, Variant {
  suggestions?: Label
  presets?: Record<string, Label>
  variants?: { cases?: Record<string, Variant>; otherwise?: Variant }
  items?: ConfigNodeTranslation
}

export interface ConfigLayerTranslation {
  groups?: Record<string, Label>
  fields?: Record<string, ConfigNodeTranslation>
  summaries?: Record<string, { missing?: string; separator?: string }>
}

export interface PluginLocaleBundleV1 {
  schemaVersion: 1
  plugin?: { displayName?: string; shortDescription?: string; description?: string }
  config?: ConfigLayerTranslation & {
    definitions?: Record<string, ConfigNodeTranslation>
    platforms?: Partial<Record<PlatformTarget, ConfigLayerTranslation>>
  }
}

export interface LocaleResolutionMeta {
  requestedLocale: PluginLocaleTag
  resolvedLocale: PluginLocaleTag | null
  defaultLocale: PluginLocaleTag | null
  fallbackUsed: boolean
}

const maxBytes = 256 * 1024

export function isPluginLocaleTag(value: unknown): value is PluginLocaleTag {
  return typeof value === 'string' && /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2})?$/u.test(value)
}

export function pluginLocalePath(locale: string): string {
  if (!isPluginLocaleTag(locale)) throw new Error('Invalid i18n locale tag.')
  return `./.agents-plugin/i18n/${locale}.json`
}

type RecordValue = Record<string, unknown>
function record(value: unknown): RecordValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
}

// The same tree of real display slots governs author validation and query projection.
// Only leaves can be written. IDs index arrays but are never writable themselves.
interface Slots { [key: string]: Slots | ((value: string) => void) }

function labels(value: unknown, keys = ['title', 'description']): Slots {
  const target = record(value)
  return Object.fromEntries(keys.filter((key) => typeof target[key] === 'string')
    .map((key) => [key, (text: string) => { target[key] = text }]))
}

function byId(values: unknown[]): Slots {
  return Object.fromEntries(values.map((value) => [String(record(value).id), labels(value)]))
}

function indexed(values: unknown, build: (value: unknown) => Slots): Slots {
  return Object.fromEntries(Object.entries(record(values)).map(([key, value]) => [key, build(value)]))
}

function properties(value: unknown): Slots {
  const { properties } = record(value)
  return properties ? { properties: indexed(properties, nodeSlots) } : {}
}

function nodeSlots(value: unknown): Slots {
  const node = record(value)
  const slots = { ...labels(node), ...properties(node) }
  if (node.suggestions) slots.suggestions = labels(node.suggestions)
  const { presets } = record(node.choices)
  if (Array.isArray(presets)) slots.presets = byId(presets)
  if (node.items) slots.items = nodeSlots(node.items)
  if (node.variants) {
    const { cases, otherwise } = record(node.variants)
    slots.variants = { cases: indexed(cases, properties), ...(otherwise ? { otherwise: properties(otherwise) } : {}) }
  }
  return slots
}

function layerSlots(value: unknown): Slots {
  const { fields, presentation } = record(value)
  const { groups, summaries } = record(presentation)
  const slots: Slots = { fields: indexed(fields, nodeSlots) }
  if (Array.isArray(groups)) slots.groups = byId(groups)
  if (summaries) slots.summaries = indexed(summaries, (value) => labels(value, ['missing', 'separator']))
  return slots
}

function pluginSlots(manifest: Pick<NormalizedPluginManifest, 'description' | 'interface'>): Slots {
  return { ...labels(manifest, ['description']), ...labels(manifest.interface, ['displayName', 'shortDescription']) }
}

function validateSlots(value: unknown, slots: Slots, location: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Expected an object at ${location}.`)
  for (const [key, translation] of Object.entries(record(value))) {
    const field = `${location}.${key}`
    if (!Object.hasOwn(slots, key)) throw new Error(`Unknown or orphan translation at ${field}.`)
    const slot = slots[key]!
    if (typeof slot === 'function') {
      if (typeof translation !== 'string' || !translation.trim()) throw new Error(`Expected non-empty text at ${field}.`)
    } else validateSlots(translation, slot, field)
  }
}

// Bundle manifests discard source definitions. Keep their translations in the
// provider digest and validate their structure without using them for display.
// Source dictionaries always bind these same keys to the actual definition tree.
function bundledDefinitionSlots(value: unknown, depth = 0): Slots {
  if (depth > 16) throw new Error('Invalid definition translation depth.')
  const node = record(value)
  const label = labels({ title: '', description: '' })
  const child = (item: unknown) => bundledDefinitionSlots(item, depth + 1)
  const variant = (item: unknown) => ({ properties: indexed(record(item).properties, child) })
  const slots: Slots = { ...label, suggestions: label, presets: indexed(node.presets, () => label), ...variant(node) }
  if (node.items !== undefined) slots.items = child(node.items)
  if (node.variants !== undefined) {
    const { cases, otherwise } = record(node.variants)
    slots.variants = { cases: indexed(cases, variant), otherwise: variant(otherwise) }
  }
  return slots
}

function validateBundle(value: unknown, manifest: NormalizedPluginManifest, mode: 'source' | 'bundle'): asserts value is PluginLocaleBundleV1 {
  const { schemaVersion, ...translations } = record(value)
  if (schemaVersion !== 1) throw new Error('Expected schemaVersion 1.')
  const slots: Slots = { plugin: pluginSlots(manifest) }
  const config = manifest.config
  if (config) {
    const layer = layerSlots(config)
    const definitions = getConfigSourceFacts(config)?.definitionSchemas.get(undefined)
    if (mode === 'source' && definitions) layer.definitions = indexed(definitions, nodeSlots)
    if (mode === 'bundle' && config.schemaVersion === 5) {
      layer.definitions = indexed(record(translations.config).definitions, bundledDefinitionSlots)
    }
    if (config.schemaVersion === 5 && config.platforms) layer.platforms = indexed(config.platforms, layerSlots)
    slots.config = layer
  }
  validateSlots(translations, slots, 'i18n')
}

// JSON.parse has already checked the syntax. Count object members before and
// after parsing so even escaped duplicate keys cannot silently overwrite text.
function memberCount(text: string): number {
  let count = 0
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|:/gu)) if (token === ':') count++
  return count
}

export async function readPluginLocaleBundle(
  root: string, manifest: NormalizedPluginManifest, locale: PluginLocaleTag, mode: 'source' | 'bundle' = 'bundle',
): Promise<PluginLocaleBundleV1> {
  const relative = pluginLocalePath(locale)
  try {
    const { sourceRealPath, rootRealPath } = await resolveCanonicalRuntimeSourceIdentity(root, relative, 'i18n')
    if (sourceRealPath !== path.join(rootRealPath, relative)) throw new Error('Expected an exact in-bundle path.')
    const file = await fs.open(sourceRealPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    try {
      const { size } = await file.stat()
      if (size > maxBytes) throw new Error(`Expected at most ${maxBytes} bytes.`)
      const bytes = Buffer.alloc(size + 1)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset !== size) throw new Error('Dictionary size changed during read.')
      // Preserve a BOM so JSON.parse rejects it just like the Active plugin manifest.
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size))
      const value: unknown = JSON.parse(text)
      validateBundle(value, manifest, mode)
      if (memberCount(text) !== memberCount(JSON.stringify(value))) throw new Error('Duplicate JSON key.')
      return value
    } finally {
      await file.close()
    }
  } catch (cause) {
    throw new Error(`Invalid ${relative}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
  }
}

export async function validatePluginLocaleFiles(root: string, manifest: NormalizedPluginManifest): Promise<void> {
  for (const locale of manifest.i18n?.locales ?? []) await readPluginLocaleBundle(root, manifest, locale)
}

type LocaleSource = { config: RecordValue; dictionary?: PluginLocaleBundleV1['config'] }
type Provider = (plugin: string, locale: string) => Promise<LocaleSource>

// Only merge validated translation objects. Consumer leaves override provider leaves.
function overlay(base: unknown, patch: unknown): RecordValue {
  const result: RecordValue = Object.assign(Object.create(null), record(base))
  for (const [key, value] of Object.entries(record(patch))) {
    result[key] = typeof value === 'string' ? value : overlay(result[key], value)
  }
  return result
}

function projectSlots(slots: Slots, values: unknown, common?: unknown): RecordValue {
  const source = record(values)
  const entries: [string, unknown][] = []
  for (const [key, slot] of Object.entries(slots)) {
    if (!Object.hasOwn(source, key)) continue
    const previous = record(common)[key]
    if (typeof slot === 'function') {
      if (source[key] !== previous) entries.push([key, source[key]])
    } else {
      const nested = projectSlots(slot, source[key], previous)
      if (Object.keys(nested).length) entries.push([key, nested])
    }
  }
  return Object.fromEntries(entries)
}

async function expandLayer(
  source: LocaleSource, slots: Slots, locale: string, provider: Provider, platform?: PlatformTarget, commonLayer?: ConfigLayerTranslation,
): Promise<ConfigLayerTranslation> {
  const profile = (owner: LocaleSource) => {
    const branch = platform ? record(record(owner.config.platforms)[platform]) : {}
    return {
      fields: { ...record(owner.config.fields), ...record(branch.fields) },
      definitions: { ...record(owner.config.definitions), ...record(branch.definitions) },
      summaries: record(record(branch.presentation ?? owner.config.presentation).summaries),
      translations: platform ? owner.dictionary?.platforms?.[platform] : undefined,
    }
  }
  // Validation has already checked ownership, depth, cycles and targets. Follow only
  // schema edges (never defaults or preset values) while source pointers still exist.
  async function inherited(node: unknown, owner: LocaleSource, summary = false): Promise<RecordValue> {
    const value = record(node)
    if (typeof value.$ref === 'string') {
      const [plugin, pointer] = value.$ref.split('#')
      const name = pointer.split('/').at(-1)!
      const target = plugin ? await provider(plugin, locale) : owner
      const layer = profile(target)
      const key = summary ? 'summaries' : 'definitions'
      const base = await inherited(layer[key][name], target, summary)
      const local = target.dictionary?.[key]?.[name]
      return overlay(overlay(base, local), summary ? layer.translations?.summaries?.[name] : undefined)
    }
    const result: RecordValue = {}
    if (value.items) result.items = await inherited(value.items, owner)
    if (value.properties) result.properties = await children(value.properties, owner)
    if (value.variants) {
      const { cases, otherwise } = record(value.variants)
      result.variants = {
        cases: await children(cases, owner),
        ...(otherwise ? { otherwise: await inherited(otherwise, owner) } : {}),
      }
    }
    return result
  }
  async function children(nodes: unknown, owner: LocaleSource, summary = false): Promise<RecordValue> {
    return Object.fromEntries(await Promise.all(Object.entries(record(nodes)).map(async ([key, value]) =>
      [key, await inherited(value, owner, summary)])))
  }
  const { fields, summaries, translations } = profile(source)
  const base = { fields: await children(fields, source), summaries: await children(summaries, source, true) }
  const { definitions: _definitions, platforms: _platforms, ...common } = source.dictionary ?? {}
  return projectSlots(slots, overlay(overlay(base, common), translations), commonLayer)
}

export async function buildPluginLocaleBundles(
  root: string, manifest: NormalizedPluginManifest, rawConfig: unknown, provider: Provider,
): Promise<Record<string, PluginLocaleBundleV1>> {
  const bundles: Record<string, PluginLocaleBundleV1> = {}
  for (const locale of manifest.i18n?.locales ?? []) {
    const dictionary = await readPluginLocaleBundle(root, manifest, locale, 'source')
    if (manifest.config) {
      const source = { config: record(rawConfig), dictionary: dictionary.config }
      const config: NonNullable<PluginLocaleBundleV1['config']> = await expandLayer(source, layerSlots(manifest.config), locale, provider)
      if (dictionary.config?.definitions) config.definitions = dictionary.config.definitions
      const platforms = manifest.config.schemaVersion === 5 ? manifest.config.platforms : undefined
      for (const [key, profile] of Object.entries(platforms ?? {})) {
        const platform = key as PlatformTarget
        const branch = await expandLayer(source, layerSlots(profile), locale, provider, platform, config)
        if (Object.keys(branch).length) (config.platforms ??= {})[platform] = branch
      }
      if (Object.keys(config).length) dictionary.config = config
      else delete dictionary.config
    }
    if (Buffer.byteLength(JSON.stringify(dictionary)) > maxBytes) throw new Error(`Merged i18n ${locale} exceeds ${maxBytes} bytes.`)
    bundles[locale] = dictionary
  }
  return bundles
}

export interface PluginLocaleProjection {
  display: Pick<NormalizedPluginManifest, 'description' | 'interface'>
  profile?: PluginConfigCompiledDefinition
  i18n: LocaleResolutionMeta
}

export function projectPluginLocale(
  manifest: NormalizedPluginManifest,
  requestedLocale: string,
  dictionaries: ReadonlyMap<string, PluginLocaleBundleV1>,
  schema?: { profile?: PluginConfigCompiledDefinition; platform?: PlatformTarget },
): PluginLocaleProjection {
  const display = structuredClone({ description: manifest.description, interface: manifest.interface })
  const profile = structuredClone(schema?.profile)
  const slots = schema ? layerSlots(profile) : pluginSlots(display)
  const candidates = [...new Set([requestedLocale, requestedLocale.split('-')[0]])].flatMap((tag) => {
    const dictionary = dictionaries.get(tag)
    if (!dictionary) return []
    const config = dictionary.config
    const branch = schema?.platform ? config?.platforms?.[schema.platform] : undefined
    return { tag, values: schema ? overlay(config, branch) : record(dictionary.plugin) }
  })
  const used = new Set<string>()
  let missing = false
  function apply(slots: Slots, sources: typeof candidates): void {
    for (const [key, slot] of Object.entries(slots)) {
      if (typeof slot === 'function') {
        const found = sources.find(({ values }) => Object.hasOwn(values, key) && typeof values[key] === 'string')
        if (!found) missing = true
        else {
          used.add(found.tag)
          slot(found.values[key] as string)
        }
      } else apply(slot, sources.map(({ tag, values }) => ({ tag, values: record(values[key]) })))
    }
  }
  apply(slots, candidates)
  const resolvedLocale = candidates.find(({ tag }) => used.has(tag))?.tag ?? null
  const i18n: LocaleResolutionMeta = {
    requestedLocale, resolvedLocale, defaultLocale: manifest.i18n?.defaultLocale ?? null,
    fallbackUsed: missing || resolvedLocale !== requestedLocale || used.size > 1,
  }
  return { display, profile, i18n }
}
