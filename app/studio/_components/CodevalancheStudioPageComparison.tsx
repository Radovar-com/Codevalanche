"use client"

// The same view can review a page in the project or a single frame on a design board.
// Old documents are read only while comparing, never as part of opening the version menu.
import { pageFailureKey, pageResult } from "./codevalancheStudioPageFailures.ts"
import { readStudioPage } from "./codevalancheStudioPageRequests.ts"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { BusyIndicator } from "@/components/ui/screen-states"
import { Check, ChevronDown } from "@/components/ui/icons"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { isCodevalanchePageSource } from "@/lib/desktop/codevalancheDesktopPageFrame"
import { readFrameStyle } from "@/lib/desktop/codevalanchePageLayout"
import type { PageIndex } from "@/lib/desktop/codevalanchePageEdits"
import { CodevalancheStudioPageFrame } from "./CodevalancheStudioPageFrame"
import { readPageDocument, type PageDocument, type PageVersion } from "./codevalancheStudioPublishedPages"

type Difference = { label: string; before?: string; after?: string }
const color = (style: string) => /(?:^|;)\s*(?:color|background(?:-color)?|--[a-z0-9_-]+)\s*:\s*(#[0-9a-f]{6})\b/iu.exec(style)?.[1]
const EXCERPT = 120
const plain = (value: string | undefined) => value?.replace(/\s+/gu, " ").trim()
const compact = (value: string | undefined) => plain(value)?.slice(0, EXCERPT)
/** The part of two long texts where they first differ, so the change itself is on screen. */
function excerpts(before = "", after = "") {
  let at = 0
  while (at < before.length && before[at] === after[at]) at++
  const start = Math.max(before.length, after.length) <= EXCERPT ? 0 : Math.max(0, at - EXCERPT / 3)
  const cut = (value: string) => value && `${start ? "…" : ""}${value.slice(start, start + EXCERPT)}${value.length > start + EXCERPT ? "…" : ""}`
  return { before: cut(before), after: cut(after) }
}
const versionLabel = (version: number) => t("studio.core.aboutVersion", { version })

// Compare the saved HTML, not the live DOM. Script output can change between frames
// without the agent having changed it. Keep the two interactive previews authoritative.
function differences(left: PageIndex, right: PageIndex) {
  const rows: Difference[] = []
  // Something was added, taken out or replaced: the rows below cannot name it.
  let unnamed = false
  const matched = new Set<string>()
  const byAnchor = new Map<string, ReturnType<PageIndex["targets"]["get"]>>()
  for (const target of left.targets.values()) {
    const name = target.node.attrs.find(a => a.name === "data-cv-anchor")?.value
    if (name) byAnchor.set(name, target)
  }
  for (const target of right.targets.values()) {
    const attr = (name: string) => target.node.attrs.find(a => a.name === name)?.value
    const anchor = attr("data-cv-anchor")
    const old = anchor ? byAnchor.get(anchor) : left.targets.get(target.selector)
    if (!old || old.node.tagName !== target.node.tagName) { unnamed = true; continue }
    matched.add(old.selector)
    const before = plain(old.text), after = plain(target.text)
    if (before !== after && (before || after)) rows.push({ label: t("studio.artifacts.text"), ...excerpts(before, after) })
    if (old.field && target.field && old.field.value !== target.field.value) {
      rows.push({ label: target.field.label, before: compact(old.field.value), after: compact(target.field.value) })
    }
    const previousStyle = old.node.attrs.find(a => a.name === "style")?.value ?? ""
    const style = attr("style") ?? ""
    if (previousStyle === style) continue
    const frame = compact(attr("data-cv-frame"))
    const oldBox = frame && readFrameStyle(previousStyle), box = frame && readFrameStyle(style)
    if (oldBox && box && (oldBox.x !== box.x || oldBox.y !== box.y || oldBox.w !== box.w || oldBox.h !== box.h)) {
      rows.push({ label: t("studio.artifacts.layoutChanges") + " · " + frame,
        before: `(${oldBox.x}, ${oldBox.y}) ${oldBox.w}×${oldBox.h}`, after: `(${box.x}, ${box.y}) ${box.w}×${box.h}` })
    } else {
      const was = color(previousStyle), now = color(style)
      rows.push({ label: [t("studio.artifacts.appearance"), frame || compact(target.text)].filter(Boolean).join(" · "),
        ...(was !== now ? { before: was, after: now } : {}) })
    }
  }
  return { rows, unnamed: unnamed || matched.size < left.targets.size }
}

type Read = { version: number; source: string; changes: Difference[]; unnamed: boolean } | "loading" | ReturnType<typeof pageFailureKey>

export function CodevalancheStudioPageComparison({ workspaceId, document: doc, versions }: {
  workspaceId: string
  document: PageDocument
  /** Earlier versions, newest first. */
  versions: readonly PageVersion[]
}) {
  const [version, setVersion] = useState(versions[0]!.version)
  const [read, setRead] = useState<Read>("loading")
  const [retry, setRetry] = useState(0)
  const { pageId, source } = doc
  useEffect(() => {
    const controller = new AbortController()
    const timeout = window.setTimeout(() => { controller.abort(); setRead("studio.artifacts.error") }, 15_000)
    setRead("loading")
    async function load() {
      const query = new URLSearchParams({ expectedWorkspaceId: workspaceId, pageId, version: String(version) })
      const response = await readStudioPage(workspaceId, query, controller.signal)
      const before = readPageDocument(await pageResult(response), workspaceId, pageId, version)
      if (!before || !isCodevalanchePageSource(before.source)) throw Error()
      let changes: Difference[] = [], unnamed = true
      // Never block a comparison of large documents on a second pair of syntax trees.
      if (before.source.length + source.length <= 512 * 1024) {
        const { indexEditablePage } = await import("@/lib/desktop/codevalanchePageEdits")
        if (controller.signal.aborted) return
        ({ rows: changes, unnamed } = differences(indexEditablePage(before.source), indexEditablePage(source)))
      }
      if (!controller.signal.aborted) setRead({ version, source: before.source, changes, unnamed })
    }
    void load().catch(cause => { if (!controller.signal.aborted) setRead(pageFailureKey(cause, "studio.artifacts.error")) }).finally(() => window.clearTimeout(timeout))
    return () => { controller.abort(); window.clearTimeout(timeout) }
  }, [workspaceId, pageId, version, source, retry])

  const ready = typeof read === "object" && read.version === version ? read : null
  const label = (v: PageVersion) => [versionLabel(v.version), v.by?.kind === "person" ? t("studio.artifacts.you") : v.summary].filter(Boolean).join(" · ")
  return <section aria-label={t("studio.artifacts.compareVersions")} data-testid="page-comparison"
    className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--ui-bg-muted)] text-platform-caption text-[var(--ui-text-primary)]">
    {typeof read === "string" && read !== "loading" ? <Banner tone="danger" className="m-3" action={<Button size="sm" variant="outline" onClick={() => setRetry(n => n + 1)}>{t("studio.core.retry")}</Button>}>{t(read)}</Banner>
      : !ready ? <BusyIndicator showLabel label={t("studio.artifacts.loading")} /> : <>
      <div className="grid min-h-0 min-w-0 flex-1 grid-rows-2 gap-2 p-2 @[680px]:grid-cols-2 @[680px]:grid-rows-1">
        {(["before", "after"] as const).map(side => {
          const prior = side === "before"
          const name = t(prior ? "studio.visualProof.before" : "studio.visualProof.after")
          const number = prior ? version : doc.version
          return <div key={side} data-testid={`page-comparison-${side}`}
            className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-cv-surface border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)]">
            <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--ui-border-subtle)] px-3">
              <strong className="truncate font-medium">{name}</strong>
              {prior && versions.length > 1 ? <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="ghost" data-testid="page-compare-base" className="cv-page-compare-base tabular-nums">
                    <span className="truncate">{versionLabel(number)}</span><ChevronDown aria-hidden className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="cv-page-versions cv-page-compare-versions overflow-auto">
                  {versions.map(v => <DropdownMenuItem key={v.version} onSelect={() => setVersion(v.version)}>
                    <span className="min-w-0 truncate">{label(v)}</span>{v.version === version && <Check aria-hidden className="ms-auto size-4" />}
                  </DropdownMenuItem>)}
                </DropdownMenuContent>
              </DropdownMenu> : <span className="truncate tabular-nums text-[var(--ui-text-muted)]">{versionLabel(number)}</span>}
            </div>
            <CodevalancheStudioPageFrame title={`${name} · ${versionLabel(number)} · ${doc.title}`} source={prior ? ready.source : source} />
          </div>
        })}
      </div>
      {ready.source !== source && <ul data-testid="page-comparison-differences" aria-live="polite"
        className="cv-page-changes shrink-0 divide-y divide-[var(--ui-border-subtle)] overflow-y-auto border-t border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-3">
        {ready.changes.map(({ label, before, after }, i) => <li key={i} className="flex flex-wrap items-baseline gap-x-2 py-2 [overflow-wrap:anywhere]">
          <span className="text-[var(--ui-text-muted)]">{label}</span>
          {before && /^#[0-9a-f]{6}$/iu.test(before) && <svg aria-hidden className="size-2.5" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill={before} /></svg>}
          {before && <del className="text-[var(--ui-text-muted)]" dir="auto">{before}</del>}
          {after && /^#[0-9a-f]{6}$/iu.test(after) && <svg aria-hidden className="size-2.5" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill={after} /></svg>}
          {after && <ins className="font-medium no-underline" dir="auto">{after}</ins>}
        </li>)}
        {(ready.unnamed || !ready.changes.length) && <li className="py-2 text-[var(--ui-text-muted)]">{t("studio.artifacts.compareCode")}</li>}
      </ul>}
    </>}
  </section>
}
