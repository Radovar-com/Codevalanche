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
import type { ProjectsUsageModel, ProjectsUsageThread, ProjectsUsageView } from "../../../lib/projects/codevalancheProjectsView.ts"
import { buildStudioConversationHref } from "./codevalancheStudioConversationData.ts"
import { formatCodevalancheStudioModelIdAsName } from "./codevalancheStudioResolvedModelSelection.ts"
import { useCodevalancheStudioProjectsView } from "./useCodevalancheStudioProjectsView.ts"
import { CopyButton } from "@/components/ui/copy-button"
import { projectSettingsUsageColumns, projectsUsageSharePercent, usageAsText } from "./project-settings/codevalancheStudioProjectSettingsWindowModel.ts"
import { ProjectSettingsBudget } from "./project-settings/ProjectSettingsBudget"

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
function breakdownColumns(models: readonly ProjectsUsageModel[], otherLabel: (count: number) => string) {
  const { named, other } = projectSettingsUsageColumns(models)
  const columns = named.map(model => ({ key: model.modelId, label: codevalancheProjectsUsageModelName(model) ?? model.modelId, models: [model] }))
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

/**
 * Project settings > Usage (owner, 30 Oct 2026: "like claude.ai"): the project's
 * totals, the coordinator's part, a breakdown by model and every thread with its
 * share. Only reported numbers; a missing one stays a dash, never a zero.
 */
export function CodevalancheStudioProjectsUsage(input: { workspaceId: string; enabled: boolean; onAuthorizationFailure(): void }) {
  const view = useCodevalancheStudioProjectsView<ProjectsUsageView>({ ...input, view: "usage" })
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
    const used = (data?.threads ?? []).filter(thread => thread.totalTokens !== null && thread.totalTokens > 0)
    return [...used].sort((a, b) => sort === "recent" ? (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "")
      : (b.totalTokens ?? 0) - (a.totalTokens ?? 0))
  }, [data, sort])
  // A project whose coordinator was never started has used nothing yet: say so, not "could not be completed".
  if (view.notStarted && !data) return <EmptyState variant="inline" testId="projects-usage-empty"className="text-[var(--cv-fg-secondary)]" message={t("studio.projects.usage.empty")} />
  if (view.loading && !data) return <SkeletonRegion label={t("studio.core.loading")}><Skeleton className="h-8 w-full" /><Skeleton className="mt-3 h-8 w-3/4" /></SkeletonRegion>
  if (!data) return view.failed ? <div className="space-y-2"><p role="alert">{t("studio.projects.errors.failed")}</p>
    <Button type="button" variant="outline" className="min-h-[var(--cv-control-lg)] w-full text-platform-body-lg" onClick={() => void view.reload()}>{t("studio.core.tryAgain")}</Button></div> : null
  const total = data.totalTokens ?? 0
  const parts = PARTS.map(part => ({ ...part, value: sumPart(data.models, part.key) }))
  const columns = breakdownColumns(data.models, count => t("studio.projectSettings.window.usageOther", { count }))
  const stats = [
    [t("studio.projects.configuration.threads"), String(threads.length)],
    [t("studio.projects.configuration.tokens"), tokens(data.totalTokens)],
    [t("studio.projects.configuration.cacheHit"), percent(data.cacheHitRate)],
    ...data.codeChanges ? [[t("studio.projects.usage.codeChanges"), <><span className="text-[var(--cv-success)]">+{tokens(data.codeChanges.additions)}</span>{" "}
      <span className="text-[var(--cv-danger)]">−{tokens(data.codeChanges.deletions)}</span></>] as const] : [],
    ...data.coordinatorShare !== null ? [[t("studio.projects.configuration.coordinator"), share(data.coordinatorShare)] as const] : [],
  ] as const
  const codeChangesText = data.codeChanges ? `+${tokens(data.codeChanges.additions)} −${tokens(data.codeChanges.deletions)}` : ""
  const shown = expanded ? threads : threads.slice(0, VISIBLE_THREADS)
  const presentation = getCodevalancheTimePresentation(), now = Date.now()
  return <div className="min-w-0 space-y-6 text-[var(--cv-fg)]" data-testid="projects-usage">
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{t("studio.projects.usage.thisProject")}</h3>
        {/* New (owner, U2): every number as text, to paste anywhere. */}
        <CopyButton size="sm" label={t("studio.projectSettings.window.usageCopy")} copiedLabel={t("studio.projectSettings.window.usageCopied")}
          value={() => usageAsText({ title: t("studio.projects.usage.thisProject"), stats: stats.map(([label, value]) => [label, typeof value === "string" ? value : codeChangesText]),
            columns: columns.map(column => column.label), totalLabel: t("studio.projects.usage.total"),
            rows: PARTS.map(part => [t(`studio.projects.configuration.${part.key}`), ...columns.map(column => tokens(sumPart(column.models, part.key))), tokens(sumPart(data.models, part.key))]),
            threadsTitle: t("studio.projects.configuration.threads"),
            threads: threads.map(thread => `${thread.title} · ${[codevalancheProjectsUsageModelName(thread), tokens(thread.totalTokens), share(thread.share)].filter(Boolean).join(" · ")}`) })} />
      </div>
      <p className="text-[var(--cv-fg-secondary)]">{t("studio.projects.configuration.usageDescription")}</p>
      <CodevalancheStudioProjectUsageStats stats={stats} />
      {!data.reported ? <EmptyState variant="inline" className="text-[var(--cv-fg-secondary)]" message={t("studio.projects.usage.empty")} /> : null}
      <CodevalancheStudioUsageRunningLine running={data.runningTurns ?? 0} counted={data.runningTurnCounted === true} />
    </section>
    {/* n10 I2: the owner's budget, which only announces; shown once the engine reports budgets (`planPercent`). */}
    {data.planPercent ? <ProjectSettingsBudget key={JSON.stringify(data.budget ?? null)} workspaceId={input.workspaceId} budget={data.budget ?? null}
      plan={data.planPercent} onChanged={() => void view.reload()} /> : null}
    {data.reported && total > 0 ? <section className="space-y-3">
      <SegmentedProgress label={t("studio.projects.usage.breakdown")} total={total} totalLabel={t("studio.projects.usage.total")}
        showLegend={false} formatCount={value => Number.isFinite(value) ? tokens(value) : unknown}
        segments={parts.map(part => ({id:part.key,label:t(`studio.projects.configuration.${part.key}`),count:part.value ?? NaN,tone:part.tone}))} />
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
            {columns.length > 1 ? <td className="py-2 ps-2 text-end">{tokens(sumPart(data.models, part.key))}</td> : null}
          </tr>)}
          <tr className="border-b border-[var(--cv-border-subtle)]">
            <th scope="row" className="py-2 text-start font-normal text-[var(--cv-fg-secondary)]">{t("studio.projects.configuration.threads")}</th>
            {columns.map(column => <td key={column.key} className="py-2 ps-2 text-end">{column.models.length === 1 ? column.models[0].threadCount : "—"}</td>)}
            {columns.length > 1 ? <td className="py-2 ps-2 text-end">{threads.length}</td> : null}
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
      <p data-testid="projects-usage-share-hint" className="text-[var(--cv-fg-secondary)]">{t("studio.projects.usage.shareHint")}</p>
      <div aria-hidden className="hidden grid-cols-[minmax(0,1fr)_5rem_4.5rem_4.5rem_3rem] gap-x-4 text-platform-caption text-[var(--cv-fg-secondary)] sm:grid">
        <span /><span /><span className="text-end">{t("studio.projects.configuration.tokens")}</span>
        <span className="text-end">{t("studio.projects.configuration.cacheHit")}</span><span className="text-end">{t("studio.projects.usage.share")}</span></div>
      <ul className="min-w-0">{shown.map(thread => <UsageThreadRow key={thread.threadId} thread={thread} workspaceId={input.workspaceId}
        tokens={tokens} percent={percent} share={share} when={thread.lastActivityAt ? describeCodevalancheRelativeTime(thread.lastActivityAt, presentation, translator, now).label : null} />)}</ul>
      {threads.length > VISIBLE_THREADS && !expanded ? <Button type="button" variant="ghost" className="min-h-[var(--cv-control-lg)] px-0 text-platform-body-lg text-[var(--cv-fg-secondary)]"
        onClick={() => setExpanded(true)}>{t("studio.projects.usage.showMore", { count: threads.length - VISIBLE_THREADS })}</Button> : null}
    </section> : null}
    {data.unreportedRunCount > 0 || data.codeChanges ? <div className="space-y-1 text-[var(--cv-fg-secondary)]">
      {data.unreportedRunCount > 0 ? <p>{t("studio.projects.usage.unreportedNote", { count: data.unreportedRunCount })}</p> : null}
      {data.codeChanges ? <p>{t("studio.projects.usage.codeChangesNote")}</p> : null}
    </div> : null}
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
  const { thread } = input, model = codevalancheProjectsUsageModelName(thread)
  return <li data-testid="projects-usage-thread" className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-b border-[var(--cv-border-subtle)] py-2 sm:grid-cols-[minmax(0,1fr)_5rem_4.5rem_4.5rem_3rem]">
    <div className="min-w-0">
      <a href={buildStudioConversationHref(input.workspaceId, thread.conversationId)} className="flex min-h-[var(--cv-control-lg)] items-center underline-offset-4 hover:underline"><span className="truncate"><bdi>{thread.title}</bdi></span></a>
      <p className="-mt-2 truncate text-[var(--cv-fg-secondary)]">{[model, input.when].filter(Boolean).join(" · ")}</p>
    </div>
    <ProgressBar value={thread.share} label={`${t("studio.projects.usage.share")}: ${thread.title}`} size="sm" className="hidden sm:block" />
    <span className="text-end tabular-nums">{input.tokens(thread.totalTokens)}</span>
    <span className="hidden text-end tabular-nums text-[var(--cv-fg-secondary)] sm:block">{input.percent(thread.cacheHitRate)}</span>
    <span className="hidden text-end tabular-nums sm:block">{input.share(thread.share)}</span>
  </li>
}

