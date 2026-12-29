// These three development-only inventories are served by Next routes.
import { z } from "zod"
import { VITRINA_COVERAGE_CATEGORIES } from "../localization/codevalancheVitrinaCoverageCopy.ts"

const count = z.number().int().nonnegative()
const text = z.string().min(1)
const labels = z.array(z.string())

function collect<T>(input: unknown[], schema: z.ZodType<T>, identify: (row: T) => string) {
  const valid: T[] = []
  const seen = new Set<string>()
  for (const raw of input) {
    const row = schema.safeParse(raw)
    if (!row.success) continue
    const key = identify(row.data)
    if (seen.has(key)) continue
    seen.add(key)
    valid.push(row.data)
  }
  return { valid, partial: input.length !== valid.length }
}

const coverageKind = z.enum(VITRINA_COVERAGE_CATEGORIES)
const sourceLine = count.positive()
const coverageFile = z.object({
  path: text, kind: text, ownership: text, sharedModules: labels, interactions: labels, exportedComponents: labels,
  routes: labels, categories: z.array(coverageKind), previews: labels,
  evidence: z.array(z.object({ category: coverageKind, symbol: z.string(), line: sourceLine, source: text })),
})
const coverage = z.object({
  schemaVersion: z.literal(1), scope: z.literal("static-source-inventory"),
  totals: z.object({ files: count, routes: count, routeLinkedFiles: count, categories: z.record(coverageKind, count) }),
  routes: z.array(z.object({ path: text, entries: labels })), files: z.array(z.unknown()),
}).transform(page => {
  const files = collect(page.files, coverageFile, row => row.path)
  return { ...page, files: files.valid, partial: files.partial || page.totals.files !== files.valid.length || page.totals.routes !== page.routes.length }
})

const colorKind = z.enum(["literal", "token", "utility", "native", "asset"])
export const vitrinaColorKinds = colorKind.options
const location = z.object({ path: text, line: sourceLine, context: z.string() })
const color = z.object({ kind: colorKind, value: text, preview: z.string(), locations: z.array(z.unknown()) }).transform(entry => {
  const locations = entry.locations.flatMap(item => location.safeParse(item).data ?? [])
  return { ...entry, locations, partial: locations.length !== entry.locations.length }
}).refine(entry => entry.locations.length > 0)
const colors = z.object({ scanned: count, unreadable: labels, entries: z.array(z.unknown()) }).transform(page => {
  const entries = collect(page.entries, color, row => row.kind + ":" + row.value)
  return { ...page, entries: entries.valid, partial: entries.partial || entries.valid.some(entry => entry.partial) }
})

const textKey = z.object({ key: text, method: text }).nullable()
const icon = z.object({
  id: text, category: text, meaning: z.string(), sourceKind: z.enum(["brand", "custom", "lucide"]), usageCount: count,
  compare: z.union([z.object({ brand: z.literal(true) }), z.object({
    brand: z.literal(false).optional(), A: textKey, B: textKey, C: textKey, D: textKey,
  })]),
})
const drawing = z.record(text, text)
const family = z.object({ title: text, ids: labels, note: z.string() })
const graphic = z.object({ file: text, reason: z.string(), count })
const asset = z.object({ path: text, kind: z.enum(["web-brand", "native-desktop"]), previewUrl: z.string().nullable() })
const icons = z.object({
  schemaVersion: z.literal(1),
  counts: z.object({
    total: count, replaceable: count, brands: count, customInProduct: count, lucideInProduct: count,
    A: count, B: count, C: count, D: count, missingA: count, missingB: count, missingD: count,
    approvedGraphicsFiles: count, approvedGraphicsSvgs: count, nativeAssets: count,
  }),
  drawings: z.object({
    A: drawing, B: z.record(text, z.object({ large: text.nullable(), small: text.nullable() })), C: drawing, D: drawing,
  }),
  items: z.array(z.unknown()), compareFamilies: z.array(z.unknown()), approvedGraphics: z.array(z.unknown()), nativeAssets: z.array(z.unknown()),
}).transform(page => {
  const items = collect(page.items, icon, row => row.id)
  const families = collect(page.compareFamilies, family, row => row.title)
  const graphics = collect(page.approvedGraphics, graphic, row => row.file)
  const assets = collect(page.nativeAssets, asset, row => row.path)
  const partial = items.partial || families.partial || graphics.partial || assets.partial ||
    items.valid.length !== page.counts.total || page.counts.brands + page.counts.replaceable !== page.counts.total ||
    assets.valid.length !== page.counts.nativeAssets || graphics.valid.length !== page.counts.approvedGraphicsFiles
  return { ...page, partial, items: items.valid, compareFamilies: families.valid, approvedGraphics: graphics.valid, nativeAssets: assets.valid }
})

export type VitrinaCoverage = z.infer<typeof coverage>
export type VitrinaColors = z.infer<typeof colors>
export type VitrinaIcons = z.infer<typeof icons>

function inventory<T>(path: string, schema: z.ZodType<T>) {
  return async (signal: AbortSignal) => {
    const response = await fetch(path, { method: "GET", signal, cache: "no-store" })
    if (!response.ok || signal.aborted) return null
    const body: unknown = await response.json()
    return signal.aborted ? null : schema.safeParse(body).data ?? null
  }
}

export const readVitrinaCoverage = inventory("/vitrina/coverage.json", coverage)
export const readVitrinaColors = inventory("/vitrina/colors.json", colors)
export const readVitrinaIcons = inventory("/vitrina/icons-compare.json", icons)
