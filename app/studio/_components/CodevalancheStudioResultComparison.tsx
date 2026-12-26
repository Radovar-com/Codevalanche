"use client"

import { useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from "react"
import { useRouter } from "next/navigation"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Check, ChevronDown, ZoomIn, ZoomOut } from "@/components/ui/icons"
import { BusyIndicator, EmptyState } from "@/components/ui/screen-states"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { ShowMore } from "@/components/ui/show-more"
import { Textarea } from "@/components/ui/textarea"
import { placeElement } from "@/lib/ui/place-element"
import { artifactKind, workspaceArtifactRecordKey, type WorkspaceArtifact } from "@/lib/codevalanche/workspace/workspaceArtifactsModel.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { artifactAgentLabel } from "./codevalancheStudioArtifactTargets.ts"
import { CodevalancheStudioArtifactTable } from "./CodevalancheStudioArtifactTable.tsx"
import { buildStudioConversationHref } from "./codevalancheStudioConversationData"
import { codevalancheStudioIntentKey, runCodevalancheStudioIntent } from "./codevalancheStudioCoordinatorIntent.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { CodevalancheStudioDiff } from "./CodevalancheStudioDiff"
import { CodevalancheStudioFileMarkdownPreview } from "./CodevalancheStudioFileMarkdownPreview.tsx"
import { CodevalancheStudioPageFrame, type PageFrameControl } from "./CodevalancheStudioPageFrame.tsx"
import { requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel.ts"
import { studioMessageRef } from "./codevalancheStudioRequestAnchor.ts"
import { useCodevalancheStudioTeam } from "./codevalancheStudioTeamContext.tsx"
import type { TeamRow } from "./codevalancheStudioTeamModel.ts"
import { observeArtifactRead } from "./useCodevalancheStudioArtifacts.ts"
import { comparableResults, contentMark, keepResultNote, readResultDetails, readResultNote, readResultText, restoreResultVersion, ResultError, resultDifferences, resultFileUrl, resultRegion,
  type ResultComparison, type ResultDetails, type ResultNote, type ResultRefusal, type ResultRegion, type ResultSide } from "./codevalancheStudioResultVersions.ts"

const REFUSED: Readonly<Record<ResultRefusal, CodevalancheStudioLocaleKey>> = {
  gone: "studio.artifacts.fileGone", versionGone: "studio.artifacts.pageVersionGone", changed: "studio.coordinator.compare.changedSince",
  inUse: "studio.coordinator.compare.inUse", tooLarge: "studio.coordinator.compare.tooLarge", failed: "studio.artifacts.error",
}
const refusalOf = (cause: unknown): ResultRefusal => cause instanceof ResultError ? cause.refusal : "failed"
const textual = (path: string) => { const kind = artifactKind(path); return kind !== "image" && kind !== "external" }

type SideRead = { details: ResultDetails | null; failure: ResultRefusal | null; text: string | null | undefined; textFailure: ResultRefusal | null; reread(details?: ResultDetails): void }

/** One side as it is on disk: its details follow the file; its words are read again only when its content is another. */
function useSide(workspaceId: string, side: ResultSide): SideRead {
  const key = workspaceArtifactRecordKey(side.row), scope = JSON.stringify([workspaceId, key])
  const [read, setRead] = useState<{ scope: string; details: ResultDetails | null; failure: ResultRefusal | null } | null>(null)
  const [again, setAgain] = useState(0)
  const row = useRef(side.row); row.current = side.row
  const version = side.version
  useEffect(() => observeArtifactRead("files", workspaceId, async signal => {
    try {
      const details = await readResultDetails(workspaceId, { row: row.current, version }, signal)
      if (!signal.aborted) setRead({ scope, details, failure: null })
      return true
    } catch (cause) {
      // What was read stays on screen with the reason beside it.
      if (!signal.aborted) setRead(previous => ({ scope, details: refusalOf(cause) === "gone" || previous?.scope !== scope ? null : previous.details, failure: refusalOf(cause) }))
      return false
    }
  }), [workspaceId, scope, version, again])
  const now = read?.scope === scope ? read : null
  const content = side.version ?? (now?.details && !now.details.missing ? `now:${now.details.current ?? now.details.modifiedAtMs}` : null)
  const contentScope = content && textual(side.row.path) ? JSON.stringify([scope, content]) : null
  const [words, setWords] = useState<{ scope: string; text: string | null; failure: ResultRefusal | null } | null>(null)
  useEffect(() => {
    if (!contentScope) return
    const controller = new AbortController()
    void readResultText(workspaceId, { row: row.current, version }, controller.signal)
      .then(text => ({ text, failure: null }), cause => ({ text: null, failure: refusalOf(cause) }))
      .then(read => { if (!controller.signal.aborted) setWords({ scope: contentScope, ...read }) })
    return () => controller.abort()
  }, [workspaceId, contentScope, version, again])
  return { details: now?.details ?? null, failure: now?.failure ?? null, text: words && words.scope === contentScope ? words.text : undefined, textFailure: words && words.scope === contentScope ? words.failure : null, reread: details => { if (details) setRead({ scope, details, failure: null }); setAgain(value => value + 1) } }
}

/** The content a pass speaks of: the one its evidence names, else the one the file had when this pass was first seen here. */
function useCheckedContent(row: TeamRow | undefined, side: ResultSide, details: ResultDetails | null): string | null {
  const passed = row?.verdict === "passed", named = passed ? row.checkedFiles?.find(file => file.path === side.row.path)?.sha256 : null
  const of = passed ? workspaceArtifactRecordKey(side.row) : null, mark = details ? contentMark(details) : null
  const [first, setFirst] = useState<{ of: string; mark: string } | null>(null)
  useEffect(() => { setFirst(kept => !of ? null : kept?.of === of || !mark ? kept : { of, mark }) }, [of, mark])
  return details?.current && named ? named : (first && first.of === of ? first.mark : mark)
}

/** What the check, or the owner, said about exactly the content on screen. */
function verdictKey(row: TeamRow | undefined, side: ResultSide, details: ResultDetails | null, checked: string | null): CodevalancheStudioLocaleKey | null {
  if (!row || !details) return null
  const shown = side.version ?? contentMark(details)
  if (row.state === "accepted" && row.acceptedFiles?.some(file => file.path === side.row.path && file.sha256 === shown)) return "studio.coordinator.team.accepted"
  if (!row.verdict) return "studio.coordinator.compare.notChecked"
  if (row.verdict === "stale" || (row.verdict === "passed" ? shown !== checked : side.version && side.version !== details.current)) return "studio.coordinator.compare.checkOther"
  return row.verdict === "passed" ? "studio.coordinator.team.verified" : row.verdict === "failed" ? "studio.coordinator.compare.checkFailed" : "studio.coordinator.compare.checkUnable"
}

/**
 * F07: two results side by side, each from its own place: who made it, when, what the check said, what was asked,
 * its versions, and a note to its own agent about exactly the content on screen.
 */
export function CodevalancheStudioResultComparison(input: {
  workspaceId: string; documents: readonly WorkspaceArtifact[]; value: ResultComparison; onChange(next: ResultComparison): void
  onOpenDefault?(row: WorkspaceArtifact): void
}) {
  const { value, workspaceId } = input
  const { t, translator } = useCodevalancheStudioLocalization()
  const surface = useCodevalancheStudioCoordinator(), team = useCodevalancheStudioTeam()?.team
  const a = useSide(workspaceId, value.a), b = useSide(workspaceId, value.b)
  const [view, setView] = useState<"preview" | "changes">("preview")
  const [zoom, setZoom] = useState<number | null>(null)
  const [noteFor, setNoteFor] = useState<string | null>(null)
  const kind = artifactKind(value.a.row.path), image = kind === "image" && artifactKind(value.b.row.path) === "image"
  const written = textual(value.a.row.path) && textual(value.b.row.path)
  const lines = useMemo(() => written && view === "changes" && typeof a.text === "string" && typeof b.text === "string" ? resultDifferences(a.text, b.text) : undefined, [written, view, a.text, b.text])
  const time = (at: number) => new Date(at).toLocaleString(translator.formattingLocale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
  const teamRow = (row: WorkspaceArtifact) => team?.rows.find(item => item.conversationId === row.conversationId)
  const checked = { a: useCheckedContent(teamRow(value.a.row), value.a, a.details), b: useCheckedContent(teamRow(value.b.row), value.b, b.details) }
  const author = (row: WorkspaceArtifact) => teamRow(row)?.title ?? artifactAgentLabel(row.agent) ?? t("studio.coordinator.compare.unknownAuthor")
  const name = (row: WorkspaceArtifact) => row.path.split("/").pop()!
  const scrolls = { a: useRef<HTMLDivElement>(null), b: useRef<HTMLDivElement>(null) }
  // A page stands in its own closed frame: the words selected there are asked of it.
  const pages = useRef<Record<"a" | "b", PageFrameControl | null>>({ a: null, b: null })
  const [pageControl] = useState(() => ({ a: (control: PageFrameControl | null) => { pages.current.a = control }, b: (control: PageFrameControl | null) => { pages.current.b = control } }))
  const chosen = value.chosen, chosenSide = value[chosen], chosenRead = chosen === "a" ? a : b
  const noteOpen = noteFor === workspaceArtifactRecordKey(chosenSide.row)
  const [note, setNote] = useState<ResultNote | null>(null)
  // What a finished note or restore changes is its own record's, whatever is chosen, or closed, by then.
  const latestValue = useRef(value); latestValue.current = value
  const stillOpen = useRef(true)
  useEffect(() => { stillOpen.current = true; return () => { stillOpen.current = false } }, [])
  const latestOpen = () => stillOpen.current ? latestValue.current : null
  const isChosen = (key: string) => { const latest = latestOpen(); return !!latest && workspaceArtifactRecordKey(latest[latest.chosen].row) === key }
  // The drafts are per result.
  const chosenKey = workspaceArtifactRecordKey(chosenSide.row)
  useEffect(() => {
    const { [latestValue.current.chosen]: { row } } = latestValue.current, kept = readResultNote(workspaceId, row)
    setNote(kept); setNoteFor(kept ? chosenKey : null)
  }, [workspaceId, chosenKey])
  const change = (next: ResultNote | null) => { keepResultNote(workspaceId, chosenSide.row, next); if (isChosen(workspaceArtifactRecordKey(chosenSide.row))) setNote(next) }
  /** `seen` is what a restore may replace: the content the person knew of, not one that came while they looked at another. */
  const picked = (side: ResultSide, version: string | null, details: ResultDetails | null): ResultSide => ({ ...side, version, seen: details?.current })
  const showVersion = (version: string | null, details: ResultDetails | null) => {
    const key = workspaceArtifactRecordKey(chosenSide.row), latest = latestOpen(), which = latest && (["a", "b"] as const).find(which => workspaceArtifactRecordKey(latest[which].row) === key)
    if (latest && which) input.onChange({ ...latest, [which]: picked(latest[which], version, details) })
  }

  const versionLabel = (side: ResultSide, details: ResultDetails | null) => {
    if (!side.version) return details?.missing ? t("studio.artifacts.missing") : [t("studio.coordinator.compare.now"), details?.modifiedAtMs ? time(details.modifiedAtMs) : null].filter(Boolean).join(" · ")
    const kept = details?.versions.find(version => version.digest === side.version)
    return kept ? time(kept.atMs) : t("studio.coordinator.compare.older")
  }
  const failed = (retry: () => void, failure: ResultRefusal) => <div className="grid justify-items-start gap-2 p-4"><p role="status" className="text-[var(--cv-warning)]">{t(REFUSED[failure])}</p>
    <Button type="button" size="sm" variant="outline" onClick={retry}>{t("studio.core.tryAgain")}</Button></div>
  const body = (which: "a" | "b") => {
    const side = value[which], read = which === "a" ? a : b, details = read.details
    if (!details) return read.failure ? failed(() => read.reread(), read.failure) : <div className="p-4"><BusyIndicator showLabel label={t("studio.artifacts.loading")} /></div>
    if (details.missing && !side.version) return <p role="status" className="p-4 text-[var(--cv-warning)]">{t("studio.artifacts.missing")}</p>
    const sideKind = artifactKind(side.row.path)
    if (sideKind === "image") return <ComparedImage title={`${name(side.row)} · ${author(side.row)}`} url={resultFileUrl(workspaceId, side.row, side.version, details.current ?? details.modifiedAtMs)}
      failed={retry => failed(retry, "failed")} zoom={zoom} scroller={scrolls[which]} follower={scrolls[which === "a" ? "b" : "a"]}
      region={which === chosen && noteOpen && note?.version === (side.version ?? details.current) ? note.region : null}
      onRegion={which === chosen && noteOpen && note && note.version === (side.version ?? details.current) ? region => change({ ...note, region }) : undefined} />
    if (read.textFailure) return failed(() => read.reread(), read.textFailure)
    if (sideKind === "external" || read.text === null) return <div className="grid justify-items-start gap-2 p-4 text-[var(--cv-fg-muted)]">
      <p>{t("studio.artifacts.unsupported")}</p>
      {details.size !== null ? <p className="tabular-nums">{t("studio.coordinator.compare.size", { size: new Intl.NumberFormat(translator.formattingLocale, { style: "unit", unit: details.size < 1_048_576 ? "kilobyte" : "megabyte", maximumFractionDigits: 1 }).format(details.size / (details.size < 1_048_576 ? 1_024 : 1_048_576)) })}</p> : null}
      {input.onOpenDefault && !side.version ? <Button type="button" size="sm" variant="outline" onClick={() => input.onOpenDefault!(side.row)}>{t("studio.artifacts.openDefault")}</Button> : null}</div>
    if (read.text === undefined) return <div className="p-4"><BusyIndicator showLabel label={t("studio.artifacts.loading")} /></div>
    return sideKind === "html" ? <CodevalancheStudioPageFrame title={`${name(side.row)} · ${author(side.row)}`} source={read.text} onControl={pageControl[which]} />
      : sideKind === "table" ? <CodevalancheStudioArtifactTable content={read.text} path={side.row.path} />
        : sideKind === "markdown" ? <CodevalancheStudioFileMarkdownPreview content={read.text} />
          : <pre tabIndex={0} dir="auto" className="min-h-0 flex-1 overflow-auto p-4 font-mono whitespace-pre-wrap text-[var(--cv-fg)] [overflow-wrap:anywhere]">{read.text}</pre>
  }
  const card = (which: "a" | "b") => {
    const side = value[which], read = which === "a" ? a : b, others = comparableResults(input.documents, side.row).filter(row => workspaceArtifactRecordKey(row) !== workspaceArtifactRecordKey(value[which === "a" ? "b" : "a"].row))
    const verdict = verdictKey(teamRow(side.row), side, read.details, checked[which])
    const older = read.details?.versions.filter(version => version.digest !== read.details!.current) ?? []
    return <section key={which} data-testid={`result-side-${which}`} aria-label={t(which === "a" ? "studio.coordinator.compare.a" : "studio.coordinator.compare.b")}
      className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-cv-surface border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)]">
      <header className="grid shrink-0 gap-0.5 border-b border-[var(--ui-border-subtle)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <strong className="shrink-0 font-medium">{t(which === "a" ? "studio.coordinator.compare.a" : "studio.coordinator.compare.b")}</strong>
          {others.length ? <DropdownMenu><DropdownMenuTrigger asChild><Button type="button" size="xs" variant="ghost" className="min-w-0" data-testid={`result-pick-${which}`}>
            <bdi className="truncate">{name(side.row)}</bdi><ChevronDown aria-hidden className="size-3.5 shrink-0" /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-80 max-w-80 overflow-auto">{others.slice(0, 50).map(row => <DropdownMenuItem key={workspaceArtifactRecordKey(row)}
              onSelect={() => input.onChange({ ...value, [which]: { row, version: null } })}><span className="grid min-w-0"><bdi className="truncate">{row.path}</bdi>
                <span className="truncate text-platform-caption text-[var(--cv-fg-muted)]">{[author(row), row.createdAt ? time(Date.parse(row.createdAt)) : null].filter(Boolean).join(" · ")}</span></span></DropdownMenuItem>)}</DropdownMenuContent></DropdownMenu>
            : <bdi className="truncate font-medium" title={side.row.path}>{name(side.row)}</bdi>}
          <span className="ms-auto min-w-0">{older.length || side.version ? <DropdownMenu><DropdownMenuTrigger asChild><Button type="button" size="xs" variant="ghost" className="max-w-full tabular-nums" data-testid={`result-version-${which}`}>
            <span className="truncate">{versionLabel(side, read.details)}</span><ChevronDown aria-hidden className="size-3.5 shrink-0" /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-80 overflow-auto">{[null, ...older].map(version => <DropdownMenuItem key={version?.digest ?? "now"} onSelect={() => input.onChange({ ...value, [which]: picked(side, version?.digest ?? null, read.details) })}>
              <span className="tabular-nums">{version ? [time(version.atMs), version.turn ? null : t("studio.coordinator.compare.beforeAgent")].filter(Boolean).join(" · ") : versionLabel({ ...side, version: null }, read.details)}</span>
              {(version?.digest ?? null) === side.version ? <Check aria-hidden className="ms-auto size-4" /> : null}</DropdownMenuItem>)}</DropdownMenuContent></DropdownMenu>
            : <span className="block truncate tabular-nums text-[var(--cv-fg-muted)]">{read.details ? versionLabel(side, read.details) : null}</span>}</span>
        </div>
        <p className="truncate text-[var(--cv-fg-muted)]" data-testid={`result-about-${which}`}>{[author(side.row), t(side.row.fromAgentCopy ? "studio.coordinator.compare.inCopy" : "studio.coordinator.compare.inProject"), verdict ? t(verdict) : null].filter(Boolean).join(" · ")}</p>
      </header>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-testid={`result-body-${which}`}>
        {read.details && read.failure ? <p role="status" data-testid={`result-failure-${which}`} className="shrink-0 px-4 pt-2 text-[var(--cv-warning)]">{t(REFUSED[read.failure])}</p> : null}{body(which)}</div>
    </section>
  }
  return <div data-testid="result-comparison" className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--ui-bg-muted)] text-platform-caption text-[var(--ui-text-primary)]">
    {written || image ? <div className="flex shrink-0 items-center justify-end gap-1 px-3 pt-2">
      {written ? <SegmentedControl value={view} onValueChange={setView} ariaLabel={t("studio.artifacts.view")} options={[{ value: "preview", label: t("studio.artifacts.preview") }, { value: "changes", label: t("studio.coordinator.compare.differences"), testId: "result-differences-tab" }]} /> : null}
      {image ? <span role="group" aria-label={t("studio.coordinator.compare.zoom")} className="flex items-center" data-testid="result-zoom">
        {(zoom ?? 100) > 25 ? <Button type="button" variant="ghost" size="icon-sm" aria-label={t("studio.artifacts.zoomOut")} onClick={() => setZoom(Math.max(25, (zoom ?? 100) - 25))}><ZoomOut aria-hidden className="size-[var(--cv-icon-sm)]" /></Button> : null}
        <Button type="button" variant="ghost" size="xs" className="tabular-nums" onClick={() => setZoom(zoom === null ? 100 : null)}>{zoom === null ? t("studio.coordinator.compare.fit") : `${zoom}%`}</Button>
        {(zoom ?? 100) < 400 ? <Button type="button" variant="ghost" size="icon-sm" aria-label={t("studio.artifacts.zoomIn")} onClick={() => setZoom(Math.min(400, (zoom ?? 75) + 25))}><ZoomIn aria-hidden className="size-[var(--cv-icon-sm)]" /></Button> : null}
      </span> : null}</div> : null}
    {written && view === "changes" ? <div className="min-h-0 flex-1 overflow-auto p-2" data-testid="result-differences">
      {lines === undefined ? a.textFailure || a.failure ? failed(() => a.reread(), (a.textFailure ?? a.failure)!) : b.textFailure || b.failure ? failed(() => b.reread(), (b.textFailure ?? b.failure)!) : a.text === null || b.text === null ? <p className="p-3 text-[var(--cv-fg-muted)]">{t("studio.artifacts.unsupported")}</p> : <BusyIndicator showLabel label={t("studio.artifacts.loading")} />
        : lines === null ? <p className="p-3 text-[var(--cv-fg-muted)]">{t("studio.coordinator.compare.tooDifferent")}</p>
          : lines.every(line => line.type === "context") ? <p className="p-3 text-[var(--cv-fg-muted)]">{t("studio.coordinator.compare.same")}</p>
            : <><p className="flex flex-wrap gap-x-4 px-1 pb-2 text-[var(--cv-fg-muted)]" data-testid="result-differences-legend"><span>{`− ${t("studio.coordinator.compare.a")} · ${author(value.a.row)}`}</span><span>{`+ ${t("studio.coordinator.compare.b")} · ${author(value.b.row)}`}</span></p>
              <CodevalancheStudioDiff lines={lines} path={value.b.row.path} copyText={null} /></>}</div>
      : <div className="grid min-h-0 min-w-0 flex-1 grid-rows-2 gap-2 p-2 @[560px]:grid-cols-2 @[560px]:grid-rows-1">{card("a")}{card("b")}</div>}
    <ChosenResult key={workspaceArtifactRecordKey(chosenSide.row)} workspaceId={workspaceId} which={chosen} side={chosenSide} read={chosenRead} pageSelection={() => pages.current[chosen]?.selection()} title={author(chosenSide.row)} teamRow={teamRow(chosenSide.row)}
      task={surface?.overview?.tasks?.find(task => task.conversationId === chosenSide.row.conversationId)}
      picker={<SegmentedControl value={chosen} onValueChange={next => input.onChange({ ...value, chosen: next })} ariaLabel={t("studio.coordinator.compare.choose")}
        options={(["a", "b"] as const).map(which => ({ value: which, label: t(which === "a" ? "studio.coordinator.compare.a" : "studio.coordinator.compare.b"), testId: `result-choose-${which}` }))} />}
      time={time} noteOpen={noteOpen} onNoteOpen={open => { const key = workspaceArtifactRecordKey(chosenSide.row); setNoteFor(shown => open ? key : shown === key ? null : shown) }} note={note} onNote={change} image={image}
      onVersion={showVersion} openThread={surface?.openThread} onSent={surface?.refresh} />
  </div>
}

/** One picture at the shared zoom (percent of its original size, or fitted); scrolling one scrolls the other. */
function ComparedImage(input: { title: string; url: string; zoom: number | null; scroller: RefObject<HTMLDivElement | null>; follower: RefObject<HTMLDivElement | null>
  region: ResultRegion | null; onRegion?(region: ResultRegion | null): void; failed(retry: () => void): ReactNode }) {
  useCodevalancheStudioLocalization()
  const [size, setSize] = useState<{ url: string; width: number; height: number } | null>(null), [failed, setFailed] = useState<string | null>(null)
  const [drag, setDrag] = useState<{ from: { x: number; y: number }; to: { x: number; y: number } } | null>(null)
  const known = size?.url === input.url ? size : null
  const zoomed = input.zoom !== null && known ? known.width * input.zoom / 100 : undefined
  const at = (event: PointerEvent<HTMLElement>) => { const box = event.currentTarget.getBoundingClientRect(); return { x: (event.clientX - box.left) / box.width * 100, y: (event.clientY - box.top) / box.height * 100 } }
  const region = drag ? resultRegion(drag.from, drag.to) : input.region
  if (failed === input.url) return input.failed(() => setFailed(null))
  return <div ref={input.scroller} tabIndex={0} aria-label={input.title} className="min-h-0 flex-1 overflow-auto p-2" onScroll={event => {
    const from = event.currentTarget, to = input.follower.current
    if (!to || !from.matches(":hover, :focus-within")) return
    to.scrollLeft = from.scrollLeft / Math.max(1, from.scrollWidth - from.clientWidth) * (to.scrollWidth - to.clientWidth)
    to.scrollTop = from.scrollTop / Math.max(1, from.scrollHeight - from.clientHeight) * (to.scrollHeight - to.clientHeight)
  }}>
    <div className={`relative mx-auto w-fit touch-none ${input.onRegion ? "cursor-crosshair" : ""}`}
      onPointerDown={input.onRegion ? event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); const from = at(event); setDrag({ from, to: from }) } : undefined}
      onPointerMove={drag ? event => setDrag({ ...drag, to: at(event) }) : undefined}
      onPointerUp={drag ? event => { input.onRegion?.(resultRegion(drag.from, at(event))); setDrag(null) } : undefined} onPointerCancel={() => setDrag(null)}>
      <img alt={input.title} src={input.url} draggable={false} onError={() => setFailed(input.url)}
        onLoad={event => setSize({ url: input.url, width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
        width={zoomed} className={zoomed === undefined ? "block max-w-full" : "block max-w-none"} />
      {region ? <span aria-hidden data-testid="result-region" className="pointer-events-none absolute border-2 border-[var(--cv-accent)]"
        ref={node => placeElement(node, { left: `${region.left}%`, top: `${region.top}%`, width: `${region.width}%`, height: `${region.height}%` })} /> : null}
    </div>
    {known ? <p className="pt-1 text-center tabular-nums text-[var(--cv-fg-muted)]">{known.width} × {known.height}</p> : null}
  </div>
}

/** Where no digest is kept, the time of the file tells that it is another content. */
const movedOn = (note: ResultNote, details: ResultDetails) => note.version === null && note.atMs !== details.modifiedAtMs

type Task = { assignmentId: string; assignmentRevision: number; conversationId?: string | null }

/** The chosen one: what was asked for it, its author, its versions and a note to its agent. */
function ChosenResult(input: {
  workspaceId: string; which: "a" | "b"; side: ResultSide; read: SideRead; pageSelection(): Promise<string> | undefined; title: string; teamRow: TeamRow | undefined; task: Task | undefined; picker: ReactNode; time(at: number): string
  noteOpen: boolean; onNoteOpen(open: boolean): void; note: ResultNote | null; onNote(note: ResultNote | null): void; image: boolean
  onVersion(version: string | null, details: ResultDetails | null): void; openThread?(conversationId: string, anchor?: string): void; onSent?(): void
}) {
  const { t } = useCodevalancheStudioLocalization(), router = useRouter()
  const { side, read, note, task } = input, details = read.details
  const [asked, setAsked] = useState<"short" | "whole">("short"), [work, setWork] = useState<"idle" | "busy">("idle")
  const [said, setSaid] = useState<{ tone: "info" | "danger"; key: CodevalancheStudioLocaleKey } | null>(null)
  const older = side.version !== null && side.version !== details?.current
  /** The note was started on another content than the file has now, and not on an older version by choice. */
  const replaced = !!note && !!details && (note.version !== (side.version ?? details.current) || movedOn(note, details))
  const shownAt = () => (side.version ? details?.versions.find(version => version.digest === side.version)?.atMs : details?.modifiedAtMs) ?? null
  /** Its words are about one version of the file; its message and its request come with that version's own answer. */
  const own = details?.of === side.version ? details : null
  const shownHere = useRef(true)
  useEffect(() => { shownHere.current = true; return () => { shownHere.current = false } }, [])
  async function startNote() {
    const inPage = await input.pageSelection()
    if (!shownHere.current) return
    const selection = window.getSelection(), words = inPage ? inPage.slice(0, 1_000) : selection && !selection.isCollapsed && (selection.anchorNode?.parentElement?.closest(`[data-testid=result-body-${input.which}]`)) ? selection.toString().trim().slice(0, 1_000) : ""
    input.onNote({ text: "", version: side.version ?? details?.current ?? null, atMs: shownAt(), quote: words || null, region: null })
    input.onNoteOpen(true); setSaid(null)
  }
  async function send() {
    if (!note?.text.trim() || !task || work === "busy") return
    setWork("busy"); setSaid(null)
    try {
      // Read once more: the note leaves only about the content it was written on.
      if (!side.version) {
        const now = await readResultDetails(input.workspaceId, side)
        if (now.current !== note.version || movedOn(note, now)) { read.reread(now); return }
      }
      const about = t("studio.coordinator.compare.about", { file: side.row.path, time: note.atMs ? input.time(note.atMs) : t("studio.coordinator.compare.now") })
      const words = [note.text.trim(), note.quote ? note.quote.split("\n").map(line => `> ${line}`).join("\n") : null,
        [about, note.region ? t("studio.coordinator.compare.area", note.region) : null].filter(Boolean).join("\n")].filter(Boolean).join("\n\n")
      await runCodevalancheStudioIntent(codevalancheStudioIntentKey({ workspaceId: input.workspaceId, assignmentId: task.assignmentId, revision: task.assignmentRevision, action: `note:${words}` }),
        requestId => requestCodevalancheStudioProjectsAction(input.workspaceId, { action: "task", taskAction: "reopen", assignmentId: task.assignmentId, expectedTaskRevision: task.assignmentRevision, requestId, note: words }))
      // Words written meanwhile were not sent: they stay.
      if (readResultNote(input.workspaceId, side.row) === note) { input.onNote(null); input.onNoteOpen(false) }
      setSaid({ tone: "info", key: "studio.coordinator.compare.noteSent" }); input.onSent?.()
    } catch { setSaid({ tone: "danger", key: "studio.coordinator.compare.noteFailed" }); input.onSent?.() } finally { setWork("idle") }
  }
  async function restore() {
    if (!side.version || work === "busy") return
    setWork("busy"); setSaid(null)
    let now: ResultDetails | undefined
    try {
      await restoreResultVersion(input.workspaceId, side.row, side.version, side.seen === undefined ? details?.current ?? null : side.seen, crypto.randomUUID())
      // Read before the old version is left: the one it replaced never shows under "it is back".
      try { now = await readResultDetails(input.workspaceId, { row: side.row, version: null }) } catch { now = undefined }
      setSaid({ tone: "info", key: "studio.coordinator.compare.restored" }); if (now) input.onVersion(null, now)
    } catch (cause) {
      setSaid({ tone: "danger", key: REFUSED[refusalOf(cause)] })
      // Told that the file changed, the person may still put this version back over what it holds now.
      if (refusalOf(cause) === "changed") {
        try { now = await readResultDetails(input.workspaceId, side) } catch { now = undefined }
        if (now) input.onVersion(side.version, now)
      }
    } finally { setWork("idle"); read.reread(now) }
  }
  const openAuthor = () => {
    const message = own?.asked.messageId
    if (input.openThread) input.openThread(side.row.conversationId, message ? studioMessageRef(message) : undefined)
    else router.push(buildStudioConversationHref(input.workspaceId, side.row.conversationId, message))
  }
  return <div className="grid max-h-1/2 shrink-0 gap-2 overflow-y-auto border-t border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-3 py-3" data-testid="result-chosen">
    <div className="flex flex-wrap items-center gap-2">{input.picker}
      <span className="ms-auto flex flex-wrap items-center gap-1">
        {side.version && older ? <Button type="button" size="sm" variant="outline" aria-busy={work === "busy"} data-testid="result-restore" onClick={() => void restore()}>{t("studio.artifacts.restoreVersion")}</Button> : null}
        {side.row.conversationId ? <Button type="button" size="sm" variant="ghost" data-testid="result-open-author" disabled={!!details && !own && !read.failure} onClick={openAuthor}>{t("studio.coordinator.compare.openAuthor")}</Button> : null}
        {task && details && !input.noteOpen ? <Button type="button" size="sm" variant="outline" data-testid="result-note-start" onMouseDown={event => event.preventDefault()} onClick={() => void startNote()}>{t("studio.coordinator.compare.note")}</Button> : null}</span></div>
    {said ? <Banner tone={said.tone} role="status" onDismiss={() => setSaid(null)} dismissLabel={t("studio.core.close")}>{t(said.key, { title: input.title })}</Banner> : null}
    {details && (details.historyUnread || !details.versions.length) ? <EmptyState variant="inline" testId="result-no-history" className="text-[var(--cv-fg-muted)]" message={t(details.historyUnread ? "studio.coordinator.compare.historyUnread" : "studio.coordinator.compare.noHistory")} /> : null}
    {own?.asked.text ? <div className="grid gap-0.5"><p className="font-medium text-[var(--cv-fg-muted)]">{t("studio.coordinator.compare.asked")}</p>
      <p dir="auto" data-testid="result-asked" className={asked === "whole" ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "line-clamp-2 [overflow-wrap:anywhere]"}>{own.asked.text}</p>
      {own.asked.text.length > 160 ? <div><ShowMore open={asked === "whole"} onClick={() => setAsked(value => value === "whole" ? "short" : "whole")}>{t(asked === "whole" ? "studio.coordinator.compare.less" : "studio.coordinator.compare.more")}</ShowMore></div> : null}</div> : null}
    {input.noteOpen && note ? <form data-testid="result-note" className="grid gap-2" onSubmit={event => { event.preventDefault(); void send() }}>
      <label htmlFor="result-note-text" className="font-medium">{t("studio.coordinator.compare.noteTo", { title: input.title })}</label>
      {replaced ? <Banner tone="warning" role="status" data-testid="result-note-replaced" action={<span className="flex flex-wrap gap-1">
        {note.version && details?.versions.some(version => version.digest === note.version) ? <Button type="button" size="sm" variant="ghost" onClick={() => input.onVersion(note.version, details)}>{t("studio.coordinator.compare.seeOld")}</Button> : null}
        <Button type="button" size="sm" variant="outline" data-testid="result-note-rebind" onClick={() => input.onNote({ ...note, version: side.version ?? details!.current, atMs: shownAt(), quote: null, region: null })}>{t("studio.coordinator.compare.rebind")}</Button></span>}>
        {t("studio.coordinator.compare.replaced")}</Banner> : null}
      {note.quote ? <blockquote dir="auto" className="line-clamp-3 border-s-2 border-[var(--ui-border-strong)] ps-2 text-[var(--cv-fg-muted)] [overflow-wrap:anywhere]">{note.quote}</blockquote> : null}
      <Textarea id="result-note-text" dir="auto" maxLength={4_000} value={note.text} autoFocus onChange={event => input.onNote({ ...note, text: event.target.value })}
        onKeyDown={event => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); void send() } }} />
      {input.image && !replaced ? <p className="text-[var(--cv-fg-muted)]">{t(note.region ? "studio.coordinator.compare.areaChosen" : "studio.coordinator.compare.areaHint")}</p> : null}
      <p className="text-[var(--cv-fg-muted)]">{t("studio.coordinator.compare.noteEffect", { file: side.row.path })}</p>
      <div className="flex justify-end gap-2"><Button type="button" size="sm" variant="ghost" onClick={() => { input.onNote(null); input.onNoteOpen(false) }}>{t("studio.core.cancel")}</Button>
        {note.text.trim() && !replaced ? <Button type="submit" size="sm" aria-busy={work === "busy"} data-testid="result-note-send">{t("studio.artifacts.sendToAgent")}</Button> : null}</div>
    </form> : null}
  </div>
}
