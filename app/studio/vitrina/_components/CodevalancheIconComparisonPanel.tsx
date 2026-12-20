"use client"

import { useEffect, useMemo, useState } from "react"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "../../_components/codevalancheStudioErrors.ts"
import { ICON_REGISTRY, type IconCategory, type IconName, type IconSize } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { ChipGroup } from "@/components/ui/chip-group"
import { Spinner } from "@/components/ui/spinner"
import { StatusPill } from "@/components/ui/status"

type CompareRef = { readonly key: string; readonly method: string }
type HeroDrawing = { readonly large: string | null; readonly small: string | null }
type CompareItem = {
  readonly id: string
  readonly category: IconCategory
  readonly meaning: string
  readonly sourceKind: "brand" | "custom" | "lucide"
  readonly usageCount: number
  readonly compare:
    | { readonly brand: true }
    | {
        readonly brand?: false
        readonly A: CompareRef | null
        readonly B: CompareRef | null
        readonly C: CompareRef | null
        readonly D: CompareRef | null
      }
}
type CompareFamily = { readonly title: string; readonly ids: readonly string[]; readonly note: string }
type ApprovedGraphic = { readonly file: string; readonly reason: string; readonly count: number }
type NativeAsset = { readonly path: string; readonly kind: "web-brand" | "native-desktop"; readonly previewUrl: string | null }

type IconComparisonCatalog = {
  readonly schemaVersion: number
  readonly counts: {
    readonly total: number
    readonly replaceable: number
    readonly brands: number
    readonly customInProduct: number
    readonly lucideInProduct: number
    readonly A: number
    readonly B: number
    readonly C: number
    readonly D: number
    readonly missingA: number
    readonly missingB: number
    readonly missingD: number
    readonly approvedGraphicsFiles: number
    readonly approvedGraphicsSvgs: number
    readonly nativeAssets: number
  }
  readonly compareFamilies: readonly CompareFamily[]
  readonly items: readonly CompareItem[]
  readonly drawings: {
    readonly A: Readonly<Record<string, string>>
    readonly B: Readonly<Record<string, HeroDrawing>>
    readonly C: Readonly<Record<string, string>>
    readonly D: Readonly<Record<string, string>>
  }
  readonly approvedGraphics: readonly ApprovedGraphic[]
  readonly nativeAssets: readonly NativeAsset[]
}

type CompareSubFilter = "all" | "missing" | "approximate" | "custom-c" | "families"
const COMPARE_PAGE_SIZE = 36
const SIZE_PX: Record<IconSize, number> = { sm: 14, md: 16, lg: 20 }

function normalize(text: string) {
  return text.toLowerCase().replace(/[\s_-]+/gu, "")
}

function useIconComparisonCatalog(enabled: boolean) {
  const [catalog, setCatalog] = useState<IconComparisonCatalog | null>(null)
  const [failed, setFailed] = useState(false)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    if (!enabled || catalog) return
    const controller = new AbortController()
    setFailed(false)
    fetch("/vitrina/icons-compare.json", { signal: controller.signal, cache: "no-store" })
      .then((res) => {
        if (!res.ok) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.vitrinaIconCatalogUnavailable, "Icon comparison catalog unavailable")
        return res.json() as Promise<IconComparisonCatalog>
      })
      .then((data) => { if (!controller.signal.aborted) setCatalog(data) })
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [enabled, catalog, reload])

  return { catalog, failed, retry: () => setReload((n) => n + 1) }
}

function SvgCell({ svg, px }: { svg: string; px: number }) {
  return (
    <span
      aria-hidden
      className="inline-flex shrink-0 items-center justify-center text-[var(--cv-fg)] [&_svg]:block [&_svg]:h-full [&_svg]:w-full"
      style={{ width: px, height: px }}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  )
}

function DirectionSlot({
  direction,
  svg,
  meta,
  tone = "neutral",
  px,
}: {
  direction: string
  svg: string | null
  meta: string
  tone?: "neutral" | "accent" | "warning"
  px: number
}) {
  return (
    <div
      data-compare-direction={direction}
      data-compare-missing={svg ? undefined : "true"}
      className="flex min-w-0 flex-col items-center justify-between gap-1 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] px-2 py-2 text-center"
    >
      <span className="text-platform-caption font-medium text-[var(--cv-fg-muted)]">{direction}</span>
      <div className="grid h-7 place-items-center">
        {svg ? <SvgCell svg={svg} px={px} /> : (
          <span className="rounded-[var(--cv-radius-pill)] bg-[var(--cv-warning-subtle)] px-2 py-0.5 text-platform-caption font-medium text-[var(--cv-warning)]">
            Missing
          </span>
        )}
      </div>
      <span
        className={
          tone === "accent"
            ? "max-w-full truncate text-platform-caption font-medium text-[var(--cv-accent)]"
            : tone === "warning"
              ? "max-w-full truncate text-platform-caption text-[var(--cv-warning)]"
              : "max-w-full truncate text-platform-caption text-[var(--cv-fg-muted)]"
        }
        title={meta}
      >
        {meta}
      </span>
    </div>
  )
}

export function CodevalancheIconComparisonPanel({
  mode,
  query,
  category,
  size,
  usage,
  onOpenUsage,
  locale,
  copy,
}: {
  mode: "compare" | "assets"
  query: string
  category: "all" | "project" | IconCategory
  size: IconSize
  usage: Readonly<Partial<Record<string, readonly string[]>>>
  onOpenUsage: (name: string) => void
  locale?: string
  copy: { loadError: string; retry: string; loading: string; empty: string; previous: string; next: string; files: string }
}) {
  const { catalog, failed, retry } = useIconComparisonCatalog(true)
  const [subFilter, setSubFilter] = useState<CompareSubFilter>("all")
  const [page, setPage] = useState(0)
  const number = useMemo(() => new Intl.NumberFormat(locale), [locale])
  const px = SIZE_PX[size]
  const term = normalize(query)

  const familyById = useMemo(() => {
    const map = new Map<string, CompareFamily>()
    for (const fam of catalog?.compareFamilies ?? []) {
      for (const id of fam.ids) map.set(id, fam)
    }
    return map
  }, [catalog])

  const filteredItems = useMemo(() => {
    if (!catalog) return []
    return catalog.items.filter((item) => {
      if (category !== "all" && category !== "project" && item.category !== category) return false
      if (term && !normalize(item.id).includes(term) && !normalize(item.meaning).includes(term)) return false
      if (subFilter === "all") return true
      if (subFilter === "families") return familyById.has(item.id)
      if (item.compare.brand) return false
      if (subFilter === "missing") return !item.compare.A || !item.compare.B || !item.compare.D
      if (subFilter === "approximate") {
        return item.compare.A?.method === "aproximare"
          || item.compare.B?.method === "aproximare"
          || item.compare.D?.method === "aproximare"
      }
      if (subFilter === "custom-c") return Boolean(item.compare.C)
      return true
    })
  }, [catalog, category, term, subFilter, familyById])

  useEffect(() => { setPage(0) }, [query, category, subFilter, mode])

  if (failed) {
    return (
      <div className="flex items-center gap-2 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-4">
        <p className="text-platform-caption text-[var(--cv-danger)]">{copy.loadError}</p>
        <Button size="sm" variant="outline" onClick={retry}>{copy.retry}</Button>
      </div>
    )
  }
  if (!catalog) {
    return <span className="flex items-center gap-2 py-4 text-platform-caption text-[var(--cv-fg-muted)]"><Spinner />{copy.loading}</span>
  }

  const c = catalog.counts

  if (mode === "assets") {
    const brandIcons = catalog.items.filter((item) => item.compare.brand && (!term || normalize(item.id).includes(term) || normalize(item.meaning).includes(term)))
    const approved = catalog.approvedGraphics.filter((g) => !term || normalize(g.file).includes(term) || normalize(g.reason).includes(term))
    const natives = catalog.nativeAssets.filter((a) => !term || normalize(a.path).includes(term))
    return (
      <div data-testid="vitrina-icons-assets-view" className="grid gap-6">
        <div className="grid gap-2">
          <h3 className="text-platform-label font-semibold">
            Brand marks in registry <span className="font-normal tabular-nums text-[var(--cv-fg-muted)]">{number.format(brandIcons.length)}</span>
          </h3>
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-2">
            {brandIcons.map((item) => {
              const entry = ICON_REGISTRY[item.id as IconName]
              const Glyph = entry?.component
              const fileCount = (usage[item.id] ?? []).length
              return (
                <Card asChild key={item.id} padding="sm">
                  <li className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      {Glyph ? <Glyph size={size} /> : null}
                      <div className="min-w-0">
                        <div className="truncate font-mono text-platform-caption font-semibold">{item.id}</div>
                        <div className="truncate text-platform-caption text-[var(--cv-fg-muted)]">{item.meaning}</div>
                      </div>
                    </div>
                    <Button variant="ghost" size="xs" type="button" onClick={() => onOpenUsage(item.id)}>
                      {number.format(fileCount)}
                    </Button>
                  </li>
                </Card>
              )
            })}
          </ul>
        </div>

        <div className="grid gap-2">
          <h3 className="text-platform-label font-semibold">
            Approved custom SVGs &amp; provider marks <span className="font-normal tabular-nums text-[var(--cv-fg-muted)]">{number.format(approved.length)} files · {number.format(c.approvedGraphicsSvgs)} SVGs</span>
          </h3>
          <ul className="grid gap-2 md:grid-cols-2">
            {approved.map((item) => (
              <Card asChild key={item.file} padding="sm">
                <li className="grid gap-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <code dir="ltr" className="min-w-0 break-all text-platform-caption font-semibold">{item.file}</code>
                    <span className="shrink-0 text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">{item.count} SVG</span>
                  </div>
                  <p className="text-platform-caption text-[var(--cv-fg-muted)]">{item.reason}</p>
                </li>
              </Card>
            ))}
          </ul>
        </div>

        <div className="grid gap-2">
          <h3 className="text-platform-label font-semibold">
            Native desktop &amp; web icon assets <span className="font-normal tabular-nums text-[var(--cv-fg-muted)]">{number.format(natives.length)}</span>
          </h3>
          <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {natives.map((asset) => (
              <Card asChild key={asset.path} padding="sm">
                <li className="flex items-center gap-3">
                  <div className="grid size-8 shrink-0 place-items-center rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)]">
                    {asset.previewUrl ? (
                      <img src={asset.previewUrl} alt="" className="size-5 object-contain" />
                    ) : (
                      <span className="font-mono text-platform-caption text-[var(--cv-fg-muted)]">
                        {asset.path.split(".").pop()?.toUpperCase()}
                      </span>
                    )}
                  </div>
                  <div className="min-w-0">
                    <code dir="ltr" className="block truncate text-platform-caption font-medium" title={asset.path}>{asset.path}</code>
                    <span className="text-platform-caption text-[var(--cv-fg-muted)]">
                      {asset.kind === "web-brand" ? "Web public asset" : "Tauri desktop icon"}
                    </span>
                  </div>
                </li>
              </Card>
            ))}
          </ul>
        </div>
      </div>
    )
  }

  const missingCount = catalog.items.filter((i) => !i.compare.brand && (!i.compare.A || !i.compare.B || !i.compare.D)).length
  const approxCount = catalog.items.filter((i) => !i.compare.brand && (i.compare.A?.method === "aproximare" || i.compare.B?.method === "aproximare" || i.compare.D?.method === "aproximare")).length
  const familyCount = catalog.items.filter((i) => familyById.has(i.id)).length
  const pageCount = Math.ceil(filteredItems.length / COMPARE_PAGE_SIZE)
  const visible = filteredItems.slice(page * COMPARE_PAGE_SIZE, (page + 1) * COMPARE_PAGE_SIZE)

  return (
    <div data-testid="vitrina-icons-compare-view" className="grid gap-4">
      {/* Live coverage bar */}
      <Card padding="sm" className="grid gap-2 bg-[var(--cv-surface-raised)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-platform-caption font-semibold text-[var(--cv-fg)]">
            Single source of truth · {number.format(c.total)} UI icons ({number.format(c.replaceable)} replaceable + {number.format(c.brands)} brands) · 0 direct imports
          </span>
          <span className="text-platform-caption text-[var(--cv-fg-muted)]">
            Compare at {px} px · migration begins only after selecting A, B, C, or D
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          <StatusPill tone="accent">A · Phosphor Fill: {c.A}/{c.replaceable} ({c.missingA} missing)</StatusPill>
          <StatusPill tone="neutral">B · Heroicons Solid: {c.B}/{c.replaceable} ({c.missingB} missing)</StatusPill>
          <StatusPill tone="accent">C · Codevalanche Solid: {c.C} custom (+A)</StatusPill>
          <StatusPill tone="neutral">D · Tabler Filled: {c.D}/{c.replaceable} ({c.missingD} missing)</StatusPill>
        </div>
      </Card>

      <ChipGroup<CompareSubFilter>
        ariaLabel="Filter comparison"
        value={subFilter}
        onValueChange={setSubFilter}
        options={[
          { value: "all", label: "All", count: catalog.items.length },
          { value: "missing", label: "Missing equivalents", count: missingCount },
          { value: "approximate", label: "Approximations", count: approxCount },
          { value: "custom-c", label: "Custom C drawings", count: c.C },
          { value: "families", label: "Overlap families", count: familyCount },
        ]}
      />

      {!visible.length ? (
        <p className="text-platform-caption text-[var(--cv-fg-muted)]">{copy.empty}</p>
      ) : (
        <ul className="grid gap-2 xl:grid-cols-2">
          {visible.map((item) => {
            const entry = ICON_REGISTRY[item.id as IconName]
            const Glyph = entry?.component
            const files = usage[item.id] ?? []
            const fam = familyById.get(item.id)
            const cmp = item.compare
            const svgA = !cmp.brand && cmp.A ? catalog.drawings.A[cmp.A.key] ?? null : null
            const hero = !cmp.brand && cmp.B ? catalog.drawings.B[cmp.B.key] ?? null : null
            const svgB = hero ? (size === "lg" ? (hero.large ?? hero.small) : (hero.small ?? hero.large)) : null
            const customC = !cmp.brand && cmp.C ? catalog.drawings.C[cmp.C.key] ?? null : null
            const svgC = customC ?? svgA
            const svgD = !cmp.brand && cmp.D ? catalog.drawings.D[cmp.D.key] ?? null : null

            return (
              <Card asChild key={item.id} padding="sm">
                <li data-compare-icon={item.id} className="grid gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-baseline gap-2">
                      <code dir="ltr" className="font-mono text-platform-caption font-semibold text-[var(--cv-fg)]">{item.id}</code>
                      <span className="text-platform-caption text-[var(--cv-fg-muted)]">{item.category}</span>
                      {fam ? (
                        <span className="rounded-[var(--cv-radius-pill)] bg-[var(--cv-info-subtle)] px-2 py-0.5 text-platform-caption text-[var(--cv-info)]" title={fam.note}>
                          {fam.title}
                        </span>
                      ) : null}
                    </div>
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      className="shrink-0 tabular-nums"
                      aria-label={`${copy.files} · ${number.format(files.length)} · ${item.id}`}
                      onClick={() => onOpenUsage(item.id)}
                    >
                      {number.format(files.length)} {copy.files.toLowerCase()}
                    </Button>
                  </div>

                  {cmp.brand ? (
                    <div className="flex items-center gap-3 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] px-3 py-2">
                      {Glyph ? <Glyph size={size} /> : null}
                      <span className="text-platform-caption text-[var(--cv-fg-muted)]">
                        Brand mark · kept as official identity ({item.meaning})
                      </span>
                    </div>
                  ) : (
                    <div className="grid grid-cols-5 gap-2">
                      <div
                        data-compare-direction="Actual"
                        className="flex min-w-0 flex-col items-center justify-between gap-1 rounded-[var(--cv-radius-control)] border border-[var(--cv-border)] bg-[var(--cv-surface-raised)] px-2 py-2 text-center"
                      >
                        <span className="text-platform-caption font-semibold text-[var(--cv-fg)]">Actual</span>
                        <div className="grid h-7 place-items-center text-[var(--cv-fg)]">
                          {Glyph ? <Glyph size={size} /> : null}
                        </div>
                        <span className="max-w-full truncate text-platform-caption text-[var(--cv-fg-muted)]">
                          {item.sourceKind === "custom" ? "custom" : "lucide"}
                        </span>
                      </div>

                      <DirectionSlot
                        direction="A · Phosphor"
                        svg={svgA}
                        meta={cmp.A ? (cmp.A.method === "aproximare" ? `~ ${cmp.A.key}` : cmp.A.key) : "no match"}
                        tone={cmp.A?.method === "aproximare" ? "warning" : "neutral"}
                        px={px}
                      />

                      <DirectionSlot
                        direction="B · Heroicons"
                        svg={svgB}
                        meta={cmp.B ? (cmp.B.method === "aproximare" ? `~ ${cmp.B.key}` : cmp.B.key) : "no match"}
                        tone={cmp.B?.method === "aproximare" ? "warning" : "neutral"}
                        px={px}
                      />

                      <DirectionSlot
                        direction="C · CV Solid"
                        svg={svgC}
                        meta={customC ? "custom C" : svgA ? "from A" : "no match"}
                        tone={customC ? "accent" : "neutral"}
                        px={px}
                      />

                      <DirectionSlot
                        direction="D · Tabler"
                        svg={svgD}
                        meta={cmp.D ? (cmp.D.method === "aproximare" ? `~ ${cmp.D.key}` : cmp.D.key) : "no match"}
                        tone={cmp.D?.method === "aproximare" ? "warning" : "neutral"}
                        px={px}
                      />
                    </div>
                  )}
                </li>
              </Card>
            )
          })}
        </ul>
      )}

      {pageCount > 1 ? (
        <div className="flex items-center gap-2">
          {page > 0 ? <Button size="sm" variant="outline" onClick={() => setPage(page - 1)}>{copy.previous}</Button> : null}
          <span className="text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">
            {number.format(page + 1)} / {number.format(pageCount)} ({number.format(filteredItems.length)})
          </span>
          {page + 1 < pageCount ? <Button size="sm" variant="outline" onClick={() => setPage(page + 1)}>{copy.next}</Button> : null}
        </div>
      ) : null}
    </div>
  )
}
