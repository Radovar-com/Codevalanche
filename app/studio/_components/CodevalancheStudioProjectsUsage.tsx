"use client"
import { useMemo, useState, type ReactNode } from "react"
import { EmptyState } from "@/components/ui/screen-states"
import { Button } from "@/components/ui/button"
import { ProgressBar, SegmentedProgress } from "@/components/ui/progress"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { describeCodevalancheRelativeTime } from "@/lib/localization/codevalancheTimeFormat"
import { getCodevalancheTimePresentation } from "@/lib/localization/codevalancheLocalePresentationRef"
import type { ProjectsUsageModel, ProjectsUsageThread } from "../../../lib/projects/codevalancheProjectsView.ts"
import { buildStudioConversationHref } from "./codevalancheStudioConversationData.ts"
import { formatCodevalancheStudioModelIdAsName } from "./codevalancheStudioResolvedModelSelection.ts"
import { useCodevalancheStudioProjectsView } from "./useCodevalancheStudioProjectsView.ts"
import { CopyButton } from "@/components/ui/copy-button"
import { projectSettingsUsageColumns, projectsUsageSharePercent, usageAsText } from "./project-settings/codevalancheStudioProjectSettingsWindowModel.ts"
import { codevalancheStudioBudgetWindowLabel, ProjectSettingsBudget } from "./project-settings/ProjectSettingsBudget"
import { CodevalancheStudioThreadUsage } from "./CodevalancheStudioThreadUsage"

/** The four parts of the project's tokens, in the order the bar and the breakdown read them. */
const PARTS = [
  { key: "inputTokens", color: "var(--cv-accent)", tone: "accent" },
  { key: "outputTokens", color: "var(--cv-info)", tone: "info" },
  { key: "cacheWrite", color: "var(--cv-warning)", tone: "warning" },
  { key: "cacheRead", color: "var(--cv-success)", tone: "success" },
] as const
type Part = typeof PARTS[number]["key"]
const VISIBLE_THREADS = 8
type Sort = "share" | "tokens" | "recent"

function codevalancheProjectsUsageModelName(row: { modelLabel: string | null; modelId: string | null }) {
  return row.modelLabel ?? (row.modelId ? formatCodevalancheStudioModelIdAsName(row.modelId) : null)
}
function partOf(model: ProjectsUsageModel, part: Part) {
  return part === "inputTokens" ? model.regularInputTokens : part === "outputTokens" ? model.outputTokens
    : part === "cacheWrite" ? model.cacheWriteTokens : model.cacheReadTokens
}
/** At most three models by name, the rest folded into "Other (N)", then Total (owner, U5, 10 Nov 2026). */
function breakdownColumns(models: readonly ProjectsUsageModel[], unnamedLabel: string, otherLabel: (count: number) => string) {
  const { named, other } = projectSettingsUsageColumns(models)
  const columns = named.map(model => ({ key: model.modelId ?? "unnamed", label: codevalancheProjectsUsageModelName(model) ?? unnamedLabel, models: [model] }))
  return other.length ? [...columns, { key: "other", label: otherLabel(other.length), models: other }] : columns
}
function sumPart(models: readonly ProjectsUsageModel[], part: Part | "threads") {
  if (part === "threads") return null
  const values = models.map(model => partOf(model, part))
  return values.some(value => value === null) ? null : values.reduce<number>((a, b) => a + b!, 0)
}

export function CodevalancheStudioProjectUsageStats({ stats }: { stats: readonly (readonly [string, ReactNode])[] }) {
  return <dl className="grid grid-cols-1 gap-x-6 text-platform-caption sm:grid-cols-3">{stats.map(([label, value]) => <div key={label}
    className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 border-b border-[var(--cv-border-subtle)] py-2">
    <dt className="text-[var(--cv-fg-secondary)]">{label}</dt><dd className="tabular-nums font-medium">{value}</dd></div>)}</dl>
}

const SCOPES = { all: "studio.coordinator.usage.all", request: "studio.coordinator.usage.request", day: "studio.coordinator.usage.day",
  week: "studio.coordinator.usage.week", month: "studio.coordinator.usage.month" } as const
type UsagePeriod = keyof typeof SCOPES
const DAYS: Partial<Record<UsagePeriod, number>> = { day: 1, week: 7, month: 30 }

/** F09: what part of the use is shown. The choice stays in place while its numbers load. */
export function CodevalancheStudioProjectsUsage(input: { workspaceId: string; enabled: boolean; onAuthorizationFailure(): void }) {
  const { t } = useCodevalancheStudioLocalization()
  const [scope, setScope] = useState<UsagePeriod>("all"), [query, setQuery] = useState<Record<string, string>>()
  const pick = (next: UsagePeriod) => {
    setScope(next)
    const days = DAYS[next]
    setQuery(next === "request" ? { scope: "request" } : days ? { since: String(Date.now() - days * 86_400_000) } : undefined)
  }
  return <div className="min-w-0 space-y-4">
    <Select value={scope} onValueChange={value => pick(value as UsagePeriod)}>
      <SelectTrigger data-testid="projects-usage-scope" className="w-auto max-w-full" aria-label={t("studio.coordinator.usage.scope")}><SelectValue /></SelectTrigger>
      <SelectContent>{(Object.keys(SCOPES) as UsagePeriod[]).map(key => <SelectItem key={key} value={key}>{t(SCOPES[key])}</SelectItem>)}</SelectContent>
    </Select>
    <UsageOf {...input} query={query} />
  </div>
}

/**
 * Project settings > Usage (owner, 30 Oct 2026: "like claude.ai"): the project's
 * totals, the coordinator's part, a breakdown by model and every thread with its
 * share. Only reported numbers; a missing one stays a dash, never a zero.
 */
function UsageOf(input: { workspaceId: string; enabled: boolean; query?: Record<string, string>; onAuthorizationFailure(): void }) {
  const view = useCodevalancheStudioProjectsView({ ...input, view: "usage" })
  const { t, translator } = useCodevalancheStudioLocalization()
  const [sort, setSort] = useState<Sort>("share"), [expanded, setExpanded] = useState(false)
  const compact = useMemo(() => {
    try { return new Intl.NumberFormat(translator.formattingLocale, { notation: "compact", maximumFractionDigits: 1 }) } catch { return new Intl.NumberFormat() }
  }, [translator.formattingLocale])
  // An unreported number reads "Unknown", never a zero or a guess.
  const unknown = t("studio.projects.resources.availability.unknown")
  const tokens = (value: number | null) => value === null ? unknown : compact.format(value)
  const percent = (value: number | null) => value === null ? unknown : `${Math.round(value * 100)}%`
  const share = (value: number | null) => value === null ? unknown : projectsUsageSharePercent(value)
  const data = view.data
  const threads = useMemo(() => {
    // The engine's own name for the Coordinator is English.
    const used = (data?.threads ?? []).filter(thread => thread.totalTokens !== null && thread.totalTokens > 0)
      .map(thread => thread.coordinator ? { ...thread, title: t("studio.projects.configuration.coordinator") } : thread)
    return [...used].sort((a, b) => sort === "recent" ? (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "")
      : sort === "share" ? (b.share ?? 0) - (a.share ?? 0) || (b.totalTokens ?? 0) - (a.totalTokens ?? 0) : (b.totalTokens ?? 0) - (a.totalTokens ?? 0))
  }, [data, sort, t])
  // A project whose coordinator was never started has used nothing yet: say so, not "could not be completed".
  if (view.notStarted && !data) return <EmptyState variant="inline" testId="projects-usage-empty"className="text-[var(--cv-fg-secondary)]" message={t("studio.projects.usage.empty")} />
  if (view.loading && !data) return <SkeletonRegion label={t("studio.core.loading")}><Skeleton className="h-8 w-full" /><Skeleton className="mt-3 h-8 w-3/4" /></SkeletonRegion>
  if (!data) return view.failed ? <div className="space-y-2"><p role="alert">{t("studio.projects.errors.failed")}</p>
    <Button type="button" variant="outline" className="min-h-[var(--cv-control-lg)] w-full text-platform-body-lg" onClick={() => void view.reload()}>{t("studio.core.tryAgain")}</Button></div> : null
  const total = data.totalTokens ?? 0
  const threadsTotal = data.partialRows?.includes("threads") ? unknown : String(threads.length)
  const modelsPartial = data.partialRows?.includes("models")
  const allModels = (part: Part) => modelsPartial ? null : sumPart(data.models, part)
  const windowLabel = (item: Parameters<typeof codevalancheStudioBudgetWindowLabel>[0]) =>
    codevalancheStudioBudgetWindowLabel(item, t as unknown as Parameters<typeof codevalancheStudioBudgetWindowLabel>[1])
  const parts = PARTS.map(part => ({ ...part, value: allModels(part.key) }))
  const columns = breakdownColumns(data.models, t("studio.coordinator.usage.modelUnknown"), count => t("studio.projectSettings.window.usageOther", { count }))
  const stats = [
    [t("studio.projects.configuration.threads"), threadsTotal],
    [t("studio.coordinator.usage.total"), tokens(data.totalTokens)],
    ...data.newTokens !== undefined ? [[t("studio.coordinator.usage.newVolume"), tokens(data.newTokens)], [t("studio.coordinator.usage.newInput"), tokens(data.inputNewTokens ?? null)]] as const : [],
    [t("studio.projects.configuration.cacheHit"), percent(data.cacheHitRate)],
    ...data.codeChanges ? [[t("studio.projects.usage.codeChanges"), <><span className="text-[var(--cv-success)]">+{tokens(data.codeChanges.additions)}</span>{" "}
      <span className="text-[var(--cv-danger)]">−{tokens(data.codeChanges.deletions)}</span></>] as const] : [],
    ...data.coordinatorShare !== null ? [[t("studio.projects.configuration.coordinator"), share(data.coordinatorShare)] as const] : [],
    ...data.verificationShare != null ? [[t("studio.coordinator.usage.verification"), share(data.verificationShare)] as const] : [],
  ] as const
  const codeChangesText = data.codeChanges ? `+${tokens(data.codeChanges.additions)} −${tokens(data.codeChanges.deletions)}` : ""
  const notes = [
    ...data.requestKnown === false ? [t("studio.coordinator.usage.noRequest")] : [],
    ...data.runCount > 0 ? [t("studio.coordinator.usage.coverage", { reported: data.runCount - data.unreportedRunCount, total: data.runCount })] : [],
    ...data.shared?.newTokens ? [t("studio.coordinator.usage.shared", { tokens: tokens(data.shared.newTokens) })] : [],
    ...data.unlisted?.newTokens ? [t("studio.coordinator.usage.unlisted", { tokens: tokens(data.unlisted.newTokens) })] : [],
    ...data.wholeCountedTurns ? [t("studio.coordinator.usage.estimated", { count: data.wholeCountedTurns })] : [],
    ...data.reported ? [t("studio.coordinator.usage.noCost")] : [],
  ]
  const shown = expanded ? threads : threads.slice(0, VISIBLE_THREADS)
  const presentation = getCodevalancheTimePresentation(), now = Date.now()
  const clock = (at: string) => { try { return new Intl.DateTimeFormat(translator.formattingLocale || undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(at)) } catch { return at } }
  return <div className="min-w-0 space-y-6 text-[var(--cv-fg)]" data-testid="projects-usage">
    {data.partialRows ? <p role="status">{t("studio.remaining.partial")}</p> : null}
    {view.failed ? <div className="space-y-2" data-testid="projects-usage-stale"><p role="alert">{t("studio.projects.errors.failed")}</p>
      <Button type="button" variant="outline" size="sm" onClick={() => void view.reload()}>{t("studio.core.tryAgain")}</Button></div> : null}
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{t("studio.projects.usage.thisProject")}</h3>
        {/* New (owner, U2): every number as text, to paste anywhere. */}
        <CopyButton size="sm" label={t("studio.projectSettings.window.usageCopy")} copiedLabel={t("studio.projectSettings.window.usageCopied")}
          value={() => usageAsText({ title: [t("studio.projects.usage.thisProject"), data.partialRows && t("studio.remaining.partial")].filter(Boolean).join(" · "),
            stats: stats.map(([label, value]) => [label, typeof value === "string" ? value : codeChangesText]),
            columns: columns.map(column => column.label), totalLabel: t("studio.projects.usage.total"),
            rows: PARTS.map(part => [t(`studio.projects.configuration.${part.key}`), ...columns.map(column => tokens(sumPart(column.models, part.key))), tokens(allModels(part.key))]),
            threadsTitle: t("studio.projects.configuration.threads"),
            threads: threads.map(thread => `${thread.title} · ${[codevalancheProjectsUsageModelName(thread), tokens(thread.totalTokens), share(thread.share)].filter(Boolean).join(" · ")}`) })} />
      </div>
      <p className="text-[var(--cv-fg-secondary)]">{t("studio.projects.configuration.usageDescription")}</p>
      <CodevalancheStudioProjectUsageStats stats={stats} />
      {!data.reported && !data.partialRows ? <EmptyState variant="inline" className="text-[var(--cv-fg-secondary)]" message={t("studio.projects.usage.empty")} /> : null}
      <CodevalancheStudioUsageRunningLine running={data.runningTurns ?? 0} counted={data.runningTurnCounted === true} />
      <div data-testid="projects-usage-basis" className="space-y-1 text-platform-caption text-[var(--cv-fg-secondary)]">{notes.map((note, index) => <p key={index}>{note}</p>)}</div>
    </section>
    {/* n10 I2: the owner's budget, which only announces; shown once the engine reports budgets (`planPercent`). */}
    {data.partialRows?.includes("windows") && data.planPercent?.available ?
      <ul className="space-y-1">{data.planPercent.windows.map(item => <li key={item.id}>
        {windowLabel(item)}
      </li>)}</ul> : data.planPercent ? <ProjectSettingsBudget key={data.budget ? JSON.stringify([data.budget.kind, data.budget.limit, data.budget.window, data.budget.since]) : "none"} workspaceId={input.workspaceId} budget={data.budget ?? null}
      plan={data.planPercent} onChanged={() => void view.reload()} /> : null}
    {data.planReadings?.length ? <section data-testid="projects-usage-plans" className="space-y-1">
      <h3 className="font-semibold">{t("studio.projects.usage.planLimits")}</h3>
      {data.planReadings.map(reading => <p key={reading.id}>{[windowLabel(reading),
        reading.observedAt ? t("studio.coordinator.usage.readAt", { when: describeCodevalancheRelativeTime(reading.observedAt, presentation, translator, now).label }) : null,
        reading.resetsAt && Date.parse(reading.resetsAt) > now ? t("studio.coordinator.usage.resets", { when: clock(reading.resetsAt) }) : reading.resetsAt && reading.stale ? t("studio.coordinator.usage.resetSince") : null,
        reading.stale ? t("studio.coordinator.usage.old") : null].filter(Boolean).join(" · ")}</p>)}
      <p className="text-platform-caption text-[var(--cv-fg-secondary)]">{t("studio.projectSettings.window.budgetPlanAccount")}</p>
    </section> : null}
    {data.reported && total > 0 ? <section className="space-y-3">
      {!modelsPartial ? <SegmentedProgress label={t("studio.projects.usage.breakdown")} total={total} totalLabel={t("studio.projects.usage.total")}
        showLegend={false} formatCount={value => Number.isFinite(value) ? tokens(value) : unknown}
        segments={parts.map(part => ({id:part.key,label:t(`studio.projects.configuration.${part.key}`),count:part.value ?? NaN,tone:part.tone}))} /> : null}
      <table className="w-full table-fixed border-collapse text-start tabular-nums">
        <thead><tr className="border-b border-[var(--cv-border-subtle)]">
          <th scope="col" className="w-2/5 py-2 text-start font-medium">{t("studio.projects.usage.breakdown")}</th>
          {columns.map(column => <th key={column.key} scope="col" className="truncate py-2 ps-2 text-end font-normal text-[var(--cv-fg-secondary)]"><bdi>{column.label}</bdi></th>)}
          {columns.length > 1 ? <th scope="col" className="py-2 ps-2 text-end font-normal text-[var(--cv-fg-secondary)]">{t("studio.projects.usage.total")}</th> : null}
        </tr></thead>
        <tbody>
          {PARTS.map(part => <tr key={part.key} className="border-b border-[var(--cv-border-subtle)]">
            <th scope="row" className="py-2 text-start font-normal"><span className="inline-flex items-center gap-2">
              <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: part.color }} />{t(`studio.projects.configuration.${part.key}`)}</span></th>
            {columns.map(column => <td key={column.key} className="py-2 ps-2 text-end">{tokens(sumPart(column.models, part.key))}</td>)}
            {columns.length > 1 ? <td className="py-2 ps-2 text-end">{tokens(allModels(part.key))}</td> : null}
          </tr>)}
          <tr className="border-b border-[var(--cv-border-subtle)]">
            <th scope="row" className="py-2 text-start font-normal text-[var(--cv-fg-secondary)]">{t("studio.projects.configuration.threads")}</th>
            {columns.map(column => <td key={column.key} className="py-2 ps-2 text-end">{column.models.length === 1 ? column.models[0].threadCount : "—"}</td>)}
            {columns.length > 1 ? <td className="py-2 ps-2 text-end">{threadsTotal}</td> : null}
          </tr>
        </tbody>
      </table>
    </section> : null}
    {threads.length ? <section className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <h3 className="font-semibold">{t("studio.projects.configuration.threads")}</h3>
        <Select value={sort} onValueChange={value => setSort(value as Sort)}>
          <SelectTrigger presentation="caption" className="ms-auto min-h-[var(--cv-control-lg)] w-auto min-w-0 max-w-full justify-end gap-1 border-0 bg-transparent px-0" aria-label={t("studio.projects.usage.sortBy")}>
            <span className="text-[var(--cv-fg-secondary)]">{t("studio.projects.usage.sortBy")}:</span> <SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="share">{t("studio.projects.usage.share")}</SelectItem>
            <SelectItem value="tokens">{t("studio.projects.configuration.tokens")}</SelectItem>
            <SelectItem value="recent">{t("studio.projects.usage.recent")}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {/* What "Share" means (1.1.69.7 live: the column was unexplained). */}
      <p data-testid="projects-usage-share-hint" className="text-[var(--cv-fg-secondary)]">{t("studio.coordinator.usage.shareOf", { tokens: tokens(data.newTokens ?? data.totalTokens) })}</p>
      <div aria-hidden className="hidden grid-cols-[minmax(0,1fr)_5rem_4.5rem_4.5rem_3rem] gap-x-4 text-platform-caption text-[var(--cv-fg-secondary)] sm:grid">
        <span /><span /><span className="text-end">{t("studio.projects.configuration.tokens")}</span>
        <span className="text-end">{t("studio.projects.configuration.cacheHit")}</span><span className="text-end">{t("studio.projects.usage.share")}</span></div>
      <ul className="min-w-0">{shown.map(thread => <UsageThreadRow key={thread.threadId} thread={thread} workspaceId={input.workspaceId}
        tokens={tokens} percent={percent} share={share} when={thread.lastActivityAt ? describeCodevalancheRelativeTime(thread.lastActivityAt, presentation, translator, now).label : null} />)}</ul>
      {threads.length > VISIBLE_THREADS && !expanded ? <Button type="button" variant="ghost" className="min-h-[var(--cv-control-lg)] px-0 text-platform-body-lg text-[var(--cv-fg-secondary)]"
        onClick={() => setExpanded(true)}>{t("studio.projects.usage.showMore", { count: threads.length - VISIBLE_THREADS })}</Button> : null}
    </section> : null}
    {data.codeChanges ? <p className="text-[var(--cv-fg-secondary)]">{t("studio.projects.usage.codeChangesNote")}</p> : null}
  </div>
}

/**
 * n10 I2 (Maintainer's table, row 11): while an agent works, says whether its turn is already in the numbers.
 * Nothing when no turn runs.
 */
export function CodevalancheStudioUsageRunningLine(input: { running: number; counted: boolean }) {
  const { t } = useCodevalancheStudioLocalization()
  if (!(input.running > 0)) return null
  return <p data-testid="projects-usage-running" className="text-platform-caption text-[var(--cv-fg-secondary)]">
    {t(input.counted ? "studio.projects.usage.runningCounted" : "studio.projects.usage.runningNotCounted")}</p>
}

function UsageThreadRow(input: { thread: ProjectsUsageThread; workspaceId: string; tokens(value: number | null): string; percent(value: number | null): string; share(value: number | null): string; when: string | null }) {
  const { t } = useCodevalancheStudioLocalization()
  const { thread } = input
  const model = thread.modelIds && thread.modelIds.length > 1 ? thread.modelIds.map(formatCodevalancheStudioModelIdAsName).join(", ") : codevalancheProjectsUsageModelName(thread)
  // Only the Coordinator and its agents have a record of each time they worked.
  const worked = thread.coordinator ? "coordinator" : thread.threadId !== thread.conversationId ? thread.threadId : null
  return <li data-testid="projects-usage-thread" className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-b border-[var(--cv-border-subtle)] py-2 sm:grid-cols-[minmax(0,1fr)_5rem_4.5rem_4.5rem_3rem]">
    <div className="min-w-0">
      <a href={buildStudioConversationHref(input.workspaceId, thread.conversationId)} className="flex min-h-[var(--cv-control-lg)] items-center underline-offset-4 hover:underline"><span className="truncate"><bdi>{thread.title}</bdi></span></a>
      <p className="-mt-2 truncate text-[var(--cv-fg-secondary)]">{[thread.verifier ? t("studio.coordinator.usage.verification") : null, model, input.when].filter(Boolean).join(" · ")}</p>
      {worked ? <CodevalancheStudioThreadUsage workspaceId={input.workspaceId} assignmentId={worked} title={thread.title} /> : null}
    </div>
    <ProgressBar value={thread.share} label={`${t("studio.projects.usage.share")}: ${thread.title}`} size="sm" className="hidden sm:block" />
    <span className="text-end tabular-nums">{input.tokens(thread.totalTokens)}</span>
    <span className="hidden text-end tabular-nums text-[var(--cv-fg-secondary)] sm:block">{input.percent(thread.cacheHitRate)}</span>
    <span className="hidden text-end tabular-nums sm:block">{input.share(thread.share)}</span>
  </li>
}

