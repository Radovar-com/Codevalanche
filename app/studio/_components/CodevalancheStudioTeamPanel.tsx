"use client"

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import { Filter } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { EmptyState, ErrorState, LoadingState } from "@/components/ui/screen-states"
import { SearchField } from "@/components/ui/search-field"
import { AgentStatusIcon, type AgentState } from "@/components/ui/status"
import { formatCodevalancheStudioDateTime, formatCodevalancheStudioNumber, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { formatCodevalancheSettingsDate, formatCodevalancheSettingsRelativeTime, formatCodevalancheSettingsTime } from "@/lib/localization/codevalancheSettingsLocalization"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { cn } from "@/lib/utils"
import {
  CODEVALANCHE_STUDIO_TEAM_NO_FILTER, CODEVALANCHE_STUDIO_TEAM_SECTIONS, countCodevalancheStudioTeamSection, filterCodevalancheStudioTeam, holdCodevalancheStudioTeamOrder,
  type Team, type TeamFilter, type TeamRow, type TeamSection, type TeamStateFilter,
} from "./codevalancheStudioTeamModel.ts"
import { describeCodevalancheStudioTeamRow, TEAM_SECTION_KEY } from "./codevalancheStudioTeamText.ts"

/** A section longer than this shows its first rows and "+N more"; a search or a filter always shows everything it found. */
const SECTION_ROWS = 8
const ICON: Readonly<Record<TeamSection, AgentState>> = { decide: "waiting", attention: "error", working: "working", waiting: "idle", check: "idle", finished: "done" }

/** "10:32", or with its day when that is not today. */
const startLabel = (at: string) => [new Date(at).toDateString() === new Date().toDateString() ? null : formatCodevalancheSettingsDate(at), formatCodevalancheSettingsTime(at)].filter(Boolean).join(", ")

/**
 * F01, the Threads destination of the project panel: the team in the owner's order (what he decides first), found by
 * search, filter and keyboard. It draws the shared projection (`buildCodevalancheStudioTeam`) and decides nothing.
 */
export function CodevalancheStudioTeamPanel(input: {
  team: Team | null
  filter: TeamFilter
  onFilter(filter: TeamFilter): void
  /** The list's reading position and the row the owner came from, restored once. */
  top: number
  row: string | null
  onLeave(place: { top: number; row: string | null }): void
  models: readonly { id: string; label: string }[]
  modelLabel(modelId: string): string
  hrefOf(row: TeamRow): string
  onOpen(event: MouseEvent<HTMLAnchorElement>, row: TeamRow): void
  /** The team is not known: still loading, or it could not be read at all. */
  failed: boolean
  /** The last update failed: the rows are the ones read then. */
  staleSinceMs: number | null
  onRetry(): void
  /** Beside the filter, and above the list: the project's pause. */
  actions?: ReactNode
  notice?: ReactNode
}) {
  const { t } = useCodevalancheStudioLocalization()
  const { team, filter } = input
  const list = useRef<HTMLDivElement>(null)
  const [reading, setReading] = useState({ pointer: false, focus: false })
  const [opened, setOpened] = useState<ReadonlySet<TeamSection>>(new Set())
  const firstRevealed = useRef<string | null>(null)
  useLayoutEffect(() => {
    const key = firstRevealed.current
    firstRevealed.current = null
    if (key && document.activeElement === document.body) {
      list.current?.querySelector<HTMLElement>(`[data-team-row="${CSS.escape(key)}"]`)?.focus()
    }
  }, [opened])
  const drawn = useRef<{ id: TeamSection; keys: string[] }[]>([])
  const drawnFor = useRef<TeamFilter | null>(null)
  const found = team ? filterCodevalancheStudioTeam(team, filter) : null
  const holds = (reading.pointer || reading.focus) && drawnFor.current === filter
  const sections = found ? holds ? holdCodevalancheStudioTeamOrder(drawn.current, found.sections) : found.sections : []
  // A decision can arrive on an existing row before the list has a decisions heading.
  const heldDecisions = holds && !sections.some(section => section.id === "decide")
    ? found?.sections.find(section => section.id === "decide") : undefined
  const decisionHeading = heldDecisions && sections.find(section => section.rows.some(row => row.section === "decide"))
  // While they read, the row under the pointer (else the focused one, else the first in view) stays at its place on
  // the screen: what came above it scrolls out of view, and is counted below. The list is lengthened when it is too short to scroll.
  const spacer = useRef<HTMLDivElement>(null)
  const places = useRef<ReadonlyMap<string, number>>(new Map())
  const shifted = useRef(false)
  useLayoutEffect(() => {
    const box = list.current
    if (box && spacer.current) {
      const edge = box.getBoundingClientRect().top - box.scrollTop, placeOf = (node: HTMLElement) => node.getBoundingClientRect().top - edge
      const rows = [...box.querySelectorAll<HTMLElement>("[data-team-row]")], now = new Map(rows.map(row => [row.dataset.teamRow!, placeOf(row)]))
      const inView = (row: HTMLElement) => { const at = places.current.get(row.dataset.teamRow!); return at !== undefined && at >= box.scrollTop && at < box.scrollTop + box.clientHeight }
      const kept = holds ? rows.find(row => row.matches(":hover")) ?? rows.find(row => row === document.activeElement && inView(row)) ?? rows.find(inView) : undefined
      const key = kept?.dataset.teamRow ?? "", moved = Math.round((now.get(key) ?? 0) - (places.current.get(key) ?? now.get(key) ?? 0))
      const top = Math.max(0, box.scrollTop + moved), end = placeOf(spacer.current) + parseFloat(getComputedStyle(box).paddingBottom)
      spacer.current.style.height = holds && top > 0 ? `${Math.max(0, top + box.clientHeight - end)}px` : "0px"
      const at = box.scrollTop
      if (moved) { box.scrollTop = top; shifted.current = box.scrollTop > 0 && box.scrollTop !== at }
      places.current = now
    }
    drawn.current = sections.map(section => ({ id: section.id, keys: section.rows.map(row => row.key) }))
    drawnFor.current = filter
  })
  // Reading further down: what changed above is counted, never moved under the eyes. At the top everything is seen.
  const [scrolled, setScrolled] = useState<"top" | "below">("top")
  const seen = useRef<ReadonlyMap<string, string>>(new Map())
  const news = (row: TeamRow) => JSON.stringify([row.section, row.state, row.verdict, row.decisions])
  useLayoutEffect(() => { if (scrolled === "top" && !shifted.current && team) seen.current = new Map(team.rows.map(row => [row.key, news(row)])) }, [scrolled, team])
  const updates = scrolled === "below" ? found?.sections.flatMap(section => section.rows).filter(row => seen.current.get(row.key) !== news(row)).length ?? 0 : 0
  // Back from a thread: the same place in the list, with the focus on the row it was opened from.
  const restored = useRef(false)
  const search = useRef<HTMLInputElement>(null)
  const retryFocus = useRef(false)
  const known = team !== null
  useLayoutEffect(() => {
    if (!known || !list.current) return
    const fromRetry = retryFocus.current
    retryFocus.current = false
    if (restored.current && !fromRetry) return
    restored.current = true
    list.current.scrollTop = input.top
    // Replace the vanished retry button only if the reader hasn't moved on.
    if (fromRetry && (!document.hasFocus() || document.activeElement !== document.body)) return
    const row = input.row ? list.current.querySelector<HTMLElement>(`[data-team-row="${CSS.escape(input.row)}"]`) : null
    if (fromRetry && !row) search.current?.focus({ preventScroll: true })
    row?.focus({ preventScroll: true })
    const at = row?.getBoundingClientRect(), box = list.current.getBoundingClientRect()
    if (at && (at.bottom <= box.top || at.top >= box.bottom)) row!.scrollIntoView({ block: "nearest" })
  }, [known, input.top, input.row])
  const place = useRef<{ top: number; row: string | null }>({ top: input.top, row: input.row })
  const leave = useRef(input.onLeave); leave.current = input.onLeave
  useEffect(() => () => leave.current(place.current), [])

  if (!team || !found) return input.failed
    ? <ErrorState presentation="panel" testId="team-unavailable" message={t("studio.coordinator.unavailable")} retryLabel={t("studio.core.tryAgain")} onRetry={() => {
        retryFocus.current = !!document.activeElement?.closest("[data-screen-error]")
        input.onRetry()
      }} />
    : <LoadingState testId="team-loading" label={t("studio.core.loading")} className="p-3" />

  const filtered = filter.scope !== "project" || filter.state !== "all" || filter.agent !== null || filter.model !== null
  const everything = filtered || filter.query.trim() !== ""
  const states: [TeamStateFilter, string][] = [["all", t("studio.coordinator.team.stateAll")],
    ...CODEVALANCHE_STUDIO_TEAM_SECTIONS.map(id => [id, t(TEAM_SECTION_KEY[id])] as [TeamStateFilter, string]), ["stopped", t("studio.coordinator.team.stateStopped")]]
  /** What tells two rows of one title apart: the agent's model, its start, or its place among them. */
  const apartOf = (row: TeamRow) => row.sameTitle ? [row.modelId ? input.modelLabel(row.modelId) : null,
    row.apart ? "startedAt" in row.apart ? startLabel(row.apart.startedAt) : formatCodevalancheStudioNumber(row.apart.place) : null].filter(Boolean).join(" · ") : ""
  const agents = team.rows.filter(row => row.assignmentId !== null)
  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-team-row]")]
    const at = rows.indexOf(document.activeElement as HTMLElement)
    if (at < 0) return
    event.preventDefault()
    rows[event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : Math.min(rows.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)))]?.focus()
  }
  const line = (row: TeamRow) => {
    const words = describeCodevalancheStudioTeamRow(row, t, formatCodevalancheSettingsRelativeTime)
    const kind = row.state === "asks" ? row.decision?.kind : null
    if (kind === "question" || kind === "coordinator_question") return [t("studio.steps.kind.question"), words].join(" · ")
    if (kind === "approval") return [t("studio.steps.kind.approval"), words].join(" · ")
    return words
  }
  return <div className="flex min-h-0 flex-1 flex-col" data-testid="team-panel">
    <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-2">
      <SearchField ref={search} size="sm" className="min-w-64 flex-1" data-testid="team-search" value={filter.query} aria-label={t("studio.coordinator.team.search")}
        placeholder={t("studio.coordinator.team.search")} onValueChange={query => input.onFilter({ ...filter, query })} />
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="sm" data-testid="team-filter" aria-pressed={filtered} className="shrink-0 gap-1.5 aria-pressed:bg-[var(--cv-surface-selected)]">
          <Filter aria-hidden className="size-4" />{t("studio.coordinator.team.filter")}</Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end" presentation="compact" className="max-h-(--ui-team-filter-max-height) w-max max-w-(--ui-team-filter-max-width) overflow-y-auto" data-testid="team-filter-menu">
          {team.currentRequestId !== null ? <>
            <DropdownMenuRadioGroup value={filter.scope} onValueChange={scope => input.onFilter({ ...filter, scope: scope === "request" ? "request" : "project" })}>
              <DropdownMenuRadioItem value="project">{t("studio.coordinator.team.scopeProject")}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="request">{t("studio.coordinator.team.scopeRequest")}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup><DropdownMenuSeparator /></> : null}
          <DropdownMenuRadioGroup value={filter.state} onValueChange={state => input.onFilter({ ...filter, state: state as TeamStateFilter })}>
            {states.map(([value, label]) => <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>)}
          </DropdownMenuRadioGroup>
          {input.models.length > 1 ? <><DropdownMenuSeparator />
            <DropdownMenuRadioGroup value={filter.model ?? ""} onValueChange={model => input.onFilter({ ...filter, model: model || null })}>
              <DropdownMenuRadioItem value="">{t("studio.coordinator.team.modelAll")}</DropdownMenuRadioItem>
              {input.models.map(model => <DropdownMenuRadioItem key={model.id} value={model.id}><bdi>{model.label}</bdi></DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup></> : null}
          {agents.length > 1 ? <><DropdownMenuSeparator />
            <DropdownMenuRadioGroup value={filter.agent ?? ""} onValueChange={agent => input.onFilter({ ...filter, agent: agent || null })}>
              <DropdownMenuRadioItem value="">{t("studio.coordinator.team.agentAll")}</DropdownMenuRadioItem>
              {/* Long titles wrap: two of them can differ only at their end. */}
              {agents.map(row => <DropdownMenuRadioItem key={row.key} value={row.assignmentId!} className="h-auto whitespace-normal"><bdi className="min-w-0 [overflow-wrap:anywhere]">{[row.title, apartOf(row)].filter(Boolean).join(" · ")}</bdi></DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup></> : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {input.actions}
    </div>
    {input.notice}
    <p role="status" className="sr-only">{team.counts.decide ? t("studio.coordinator.team.countDecide", { count: team.counts.decide }) : ""}</p>
    {input.staleSinceMs !== null ? <ErrorState testId="team-stale" className="px-3" message={t("studio.coordinator.team.stale", { time: formatCodevalancheSettingsRelativeTime(input.staleSinceMs) })}
      retryLabel={t("studio.core.tryAgain")} onRetry={input.onRetry} /> : null}
    <div ref={list} data-testid="team-list" className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3 [scrollbar-gutter:stable]", (reading.pointer || reading.focus) && "[overflow-anchor:none]")}
      onPointerEnter={() => setReading(now => ({ ...now, pointer: true }))} onPointerLeave={() => setReading(now => ({ ...now, pointer: false }))}
      onFocus={() => setReading(now => ({ ...now, focus: true }))}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setReading(now => ({ ...now, focus: false })) }}
      onScroll={event => { shifted.current = false; place.current = { ...place.current, top: event.currentTarget.scrollTop }; setScrolled(event.currentTarget.scrollTop > 0 ? "below" : "top") }} onKeyDown={moveFocus}>
      {updates ? <div className="sticky top-2 z-10 flex h-0 justify-center"><Button type="button" variant="outline" size="sm" data-testid="team-new-updates" className="bg-[var(--ui-bg-surface)]"
        onClick={() => list.current?.scrollTo({ top: 0 })}>{t("studio.coordinator.team.newUpdates", { count: updates })}</Button></div> : null}
      {sections.map(({ id, rows }) => {
        // Reading holds the rows in place, but the counts must follow their current states.
        const currentRows = holds ? found.sections.find(section => section.id === id)?.rows ?? [] : rows
        // The row the owner came from was in the part "+N more" opens: it is open when they come back.
        const shown = everything || opened.has(id) || rows.findIndex(row => row.key === input.row) >= SECTION_ROWS ? rows : rows.slice(0, SECTION_ROWS)
        return <section key={id} data-testid={`team-section-${id}`} aria-labelledby={`team-${id}`} className="pt-2">
          <h3 id={`team-${id}`} className="flex items-center gap-2 px-2 py-1 text-platform-caption font-medium text-[var(--cv-fg-muted)]">
            {heldDecisions && decisionHeading?.id === id && <bdi>{t("studio.coordinator.team.countDecide", {
              count: countCodevalancheStudioTeamSection("decide", heldDecisions.rows),
            })} ·</bdi>}
            {t(TEAM_SECTION_KEY[id])}<span className="tabular-nums">{formatCodevalancheStudioNumber(countCodevalancheStudioTeamSection(id, currentRows))}</span></h3>
          <ul className="grid grid-cols-1">{shown.map(row => {
            const words = line(row), changed = row.updatedAt ? t("studio.coordinator.team.changed", { time: formatCodevalancheStudioDateTime(row.updatedAt) }) : undefined
            const apart = apartOf(row)
            return <li key={row.key}><a data-team-row={row.key} data-state={row.state} data-conversation-id={row.conversationId} href={input.hrefOf(row)} aria-description={changed}
              onClick={event => { place.current = { ...place.current, row: row.key }; input.onOpen(event, row) }}
              className={cn("group ui-hover-surface flex min-h-12 min-w-0 items-start gap-2 rounded-cv-panel px-2 py-1.5 no-underline", PLATFORM_FOCUS_RING_INSET_CLASS)}>
              <AgentStatusIcon state={ICON[row.section]} decorative size={14} className="mt-1 shrink-0" />
              <span className="grid min-w-0 flex-1 grid-cols-1">
                <span className="flex min-w-0 items-baseline gap-2">
                  <span dir="auto" className="min-w-0 flex-1 truncate text-platform-label text-[var(--cv-fg)] [text-align:-webkit-match-parent]" title={row.title}>{/* Its first strong letter gives the line its direction (a bdi would hide it), so what is cut is the end. */}{row.title}
                    {apart ? <span className="text-[var(--cv-fg-muted)]"> · <bdi>{apart}</bdi></span> : null}</span>
                  {row.updatedAt ? <time dateTime={row.updatedAt} title={changed}
                    className="shrink-0 text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">
                    <span className="group-focus-visible:hidden">{formatCodevalancheSettingsRelativeTime(row.updatedAt)}</span>
                    {/* A title shows under the pointer only: from the keyboard the full time takes the place of the short one. */}
                    <span className="hidden group-focus-visible:inline">{formatCodevalancheStudioDateTime(row.updatedAt)}</span></time> : null}
                </span>
                {/* What the owner has to decide is read whole; the rest keeps to one line. */}
                <span className={cn("text-platform-caption text-[var(--cv-fg-secondary)]", row.section === "decide" ? "[overflow-wrap:anywhere]" : "truncate")} title={words}>{words}</span>
              </span>
            </a></li>
          })}</ul>
          {shown.length < rows.length ? <Button type="button" variant="ghost" size="sm" data-testid={`team-more-${id}`} onClick={event => {
            if (event.detail === 0) firstRevealed.current = rows[shown.length]?.key ?? null
            setOpened(now => new Set([...now, id]))
          }}>
            {t("studio.coordinator.awayLine.more", { count: formatCodevalancheStudioNumber(rows.length - shown.length) })}</Button> : null}
        </section>
      })}
      {!sections.length ? team.rows.length === 0
        ? <EmptyState variant="inline" testId="team-empty" className="px-2 py-3 text-platform-label text-[var(--cv-fg-muted)]" message={t("studio.coordinator.team.empty")} />
        : <EmptyState testId="team-no-match" message={t("studio.coordinator.team.noMatch")} actionLabel={t("studio.boards.showAll")} onAction={() => {
          input.onFilter(CODEVALANCHE_STUDIO_TEAM_NO_FILTER)
          list.current?.parentElement?.querySelector<HTMLInputElement>('input[type="search"]')?.focus()
        }} /> : null}
      {found.decisionsElsewhere > 0 ? <p data-testid="team-elsewhere" className="px-2 pt-2 text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.coordinator.team.decisionsElsewhere", { count: found.decisionsElsewhere })}</p> : null}
      {found.unknownRequest > 0 ? <p data-testid="team-unknown-request" className="px-2 pt-1 text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.coordinator.team.olderUnknown", { count: found.unknownRequest })}</p> : null}
      <div ref={spacer} aria-hidden />
    </div>
  </div>
}
