"use client"

import { Icon, type IconNode } from "lucide-react"
import { useEffect, useState, type CSSProperties } from "react"
import { defineIcon, type IconEntry, type IconProps } from "./icon"
import { ICON_REGISTRY, type IconName } from "./registry"

type Catalog = Readonly<Record<string, IconNode | string>>
let cached: Catalog | null = null
let pending: Promise<Catalog> | null = null

function loadCatalog(): Promise<Catalog> {
  if (cached) return Promise.resolve(cached)
  pending ??= import("./project-icon-nodes.json")
    .then(module => { cached = module.default as unknown as Catalog; return cached })
    .catch(error => { pending = null; throw error })
  return pending
}

export function useCodevalancheProjectLucideCatalog(enabled: boolean) {
  const [value, setValue] = useState<Catalog | null>(cached)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!enabled || value) return
    let live = true
    setFailed(false)
    void loadCatalog().then(catalog => { if (live) setValue(catalog) }).catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [enabled, value, attempt])
  return { catalog: value, failed, loading: enabled && !value && !failed, retry: () => setAttempt(value => value + 1) }
}

const RENAMED_GLYPHS: Record<string, IconName> = {
  "list-filter": "Filter",
  "clock-3": "Clock",
  "youtube": "YouTubeBrand",
  "github": "GitHubBrand",
  "circle-alert": "ErrorNotice",
  "circle-dot": "StatusPending",
  "triangle-alert": "Warning",
  "octagon-alert": "Warning",
}
const generatedEntries = new WeakMap<Catalog, Map<string, IconEntry>>()

function resolveName(name: string, catalog: Catalog | null) {
  let current = name
  // A malformed alias chain must never stall a project card or the gallery.
  const visited = new Set<string>()
  while (catalog && Object.hasOwn(catalog, current)) {
    const entry = catalog[current]
    if (typeof entry !== "string" || !entry.startsWith("@")) return current
    if (visited.has(current)) return null
    visited.add(current)
    current = entry.slice(1)
  }
  return current
}

/** A saved project alias resolves to the same drawing as its canonical glyph. */
export function projectIconEntry(name: string, catalog: Catalog | null): IconEntry | undefined {
  const resolved = resolveName(name, catalog)
  if (!resolved) return undefined
  const symbol = RENAMED_GLYPHS[resolved] ?? resolved.replace(/(^|-)([a-z0-9])/gu, (_, _separator, initial: string) => initial.toUpperCase())
  if (Object.hasOwn(ICON_REGISTRY, symbol)) return ICON_REGISTRY[symbol as IconName]
  if (!catalog || !Object.hasOwn(catalog, resolved)) return undefined
  const iconNode = catalog[resolved]
  if (!Array.isArray(iconNode)) return undefined
  let entries = generatedEntries.get(catalog)
  if (!entries) {
    entries = new Map()
    generatedEntries.set(catalog, entries)
  }
  const previous = entries.get(resolved)
  if (previous) return previous
  const glyph = defineIcon(resolved, "system", "Project or mission identity", props => <Icon iconNode={iconNode} {...props} />)
  entries.set(resolved, glyph.entry)
  return glyph.entry
}

export function CodevalancheProjectLucideGlyph({ name, catalog, className, style, testId }: {
  name: string
  catalog: Catalog | null
  className?: string
  style?: CSSProperties
  testId?: string
}) {
  const Glyph = projectIconEntry(name, catalog)?.component
  return Glyph ? <Glyph className={className} style={style} data-testid={testId} /> : null
}

export function ProjectIcon({ name, ...props }: IconProps & { name: string }) {
  const immediate = projectIconEntry(name, null)
  const { catalog } = useCodevalancheProjectLucideCatalog(!immediate)
  const Glyph = (immediate ?? projectIconEntry(name, catalog))?.component
  return Glyph ? <Glyph {...props} /> : null
}
