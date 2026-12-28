"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { PropertyList } from "@/components/ui/anchored-popover"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton"
import { formatCodevalancheSettingsRelativeTime } from "@/lib/localization/codevalancheSettingsLocalization"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { projectsUsageSharePercent } from "./project-settings/codevalancheStudioProjectSettingsWindowModel.ts"
import { useCodevalancheStudioProjectsView } from "./useCodevalancheStudioProjectsView.ts"

/** Why an agent started, in words; a reason not listed here is not shown. */
export const CODEVALANCHE_START_REASONS: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  first: "studio.coordinator.why.first", message: "studio.coordinator.why.message", cut_off: "studio.coordinator.why.cut_off", limit_back: "studio.coordinator.why.limit_back",
  pause_ended: "studio.coordinator.why.pause_ended", owner: "studio.coordinator.why.owner", peer: "studio.coordinator.why.peer", itself: "studio.coordinator.why.itself",
  continues: "studio.coordinator.usage.continues",
}
const ENDS: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  finished: "studio.coordinator.usage.finished", failed: "studio.coordinator.usage.failed", interrupted: "studio.coordinator.usage.interrupted", stopped: "studio.coordinator.usage.stopped",
}
const nothing = () => {}
/** From here on a conversation counts as almost full, like the first alert of a budget. */
const ALMOST_FULL = 80

/**
 * F09: what one agent, or the Coordinator, used and each time it worked. `line`: its short total is the button
 * and is read again when `line` changes (a turn began or ended); otherwise nothing is read until it is opened.
 * `freshThread`: offered beside going on here once the conversation is almost full. Nothing changes by itself.
 */
export function CodevalancheStudioThreadUsage({ workspaceId, assignmentId, title, line, freshThread }: { workspaceId: string; assignmentId: string; title: string; line?: string; freshThread?: ReactNode }) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const [dialog, setDialog] = useState<"closed" | "open">("closed")
  const { data, loading, failed, reload } = useCodevalancheStudioProjectsView({ workspaceId, view: "turns", enabled: dialog === "open" || line !== undefined, query: { assignmentId }, onAuthorizationFailure: nothing })
  const read = useRef(line)
  useEffect(() => { if (read.current !== line) { read.current = line; void reload() } }, [line, reload])
  const compact = (value: number) => new Intl.NumberFormat(translator.formattingLocale || undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value)
  const tokens = (value: number | null | undefined) => value === null || value === undefined ? t("studio.projects.resources.availability.unknown") : compact(value)
  const used = data?.used.newTokens
  const context = data?.context, full = (context?.percent ?? 0) >= ALMOST_FULL
  const percent = context?.percent == null ? null : new Intl.NumberFormat(translator.formattingLocale || undefined, { style: "percent", maximumFractionDigits: 0 }).format(context.percent / 100)
  const volume = line === undefined ? t("studio.coordinator.usage.activations") : used === null || used === undefined ? t("studio.coordinator.usage.lineUnknown") : t("studio.coordinator.usage.line", { tokens: compact(used) })
  const label = line !== undefined && full ? `${volume} · ${t("studio.coordinator.usage.context")} ${percent}` : volume
  if (line !== undefined && !data && dialog === "closed") return null
  return <Dialog open={dialog === "open"} onOpenChange={next => setDialog(next ? "open" : "closed")}>
    <DialogTrigger asChild><Button type="button" variant="ghost" size="sm" className={line === undefined ? "-ms-2" : "shrink-0"} data-testid="thread-usage"
      aria-label={line === undefined ? `${label}: ${title}` : undefined}>{label}</Button></DialogTrigger>
    <DialogContent data-testid="thread-usage-dialog" className="max-h-(--ui-tall-dialog-max-height) overflow-y-auto">
      <DialogHeader><DialogTitle><bdi>{title}</bdi></DialogTitle><DialogDescription>{t("studio.coordinator.usage.activationsDetail")}</DialogDescription></DialogHeader>
      {!data ? failed ? <div className="grid justify-items-start gap-2"><p role="alert">{t("studio.projects.errors.failed")}</p><Button type="button" variant="outline" size="sm" onClick={() => void reload()}>{t("studio.core.tryAgain")}</Button></div>
        : loading ? <SkeletonRegion label={t("studio.core.loading")}><Skeleton className="h-24 w-full" /></SkeletonRegion> : null
        : <div className="grid min-w-0 gap-4 text-platform-label">
          {failed ? <div className="grid justify-items-start gap-2"><p role="alert">{t("studio.projects.errors.failed")}</p><Button type="button" variant="outline" size="sm" onClick={() => void reload()}>{t("studio.core.tryAgain")}</Button></div> : null}
          {data.partialRows ? <p role="status">{t("studio.remaining.partial")}</p> : null}
          <PropertyList rows={[
            { id: "total", name: t("studio.coordinator.usage.total"), value: tokens(data.used.totalTokens) },
            { id: "volume", name: t("studio.coordinator.usage.newVolume"), value: tokens(data.used.newTokens) },
            { id: "input", name: t("studio.coordinator.usage.newInput"), value: tokens(data.used.inputNewTokens) },
            ...data.share === null ? [] : [{ id: "share", name: t("studio.coordinator.usage.share"), value: projectsUsageSharePercent(data.share) }],
            ...!context ? [] : [{ id: "context", name: t("studio.coordinator.usage.context"), value: [percent, context.window === null ? tokens(context.used) : `${tokens(context.used)} / ${tokens(context.window)}`,
              context.at ? t("studio.coordinator.usage.readAt", { when: formatCodevalancheSettingsRelativeTime(context.at) }) : null].filter(Boolean).join(" · ") }],
          ]} />
          {full ? <div data-testid="thread-almost-full" className="grid justify-items-start gap-2"><p>{t(freshThread ? "studio.coordinator.usage.almostFull" : "studio.coordinator.usage.almostFullHere")}</p>
            <div className="flex flex-wrap gap-2"><Button type="button" variant="outline" size="sm" onClick={() => setDialog("closed")}>{t("studio.coordinator.usage.continueHere")}</Button>{freshThread}</div></div> : null}
          {data.runCount ? <p className="text-[var(--cv-fg-secondary)]">{t("studio.coordinator.usage.coverage", { reported: data.reportedRunCount, total: data.runCount })}</p> : null}
          <ul className="grid min-w-0">{data.turns.map((turn, index) => {
            const why = turn.why === "updates" ? t("studio.coordinator.usage.updates", { count: turn.updates ?? 0 }) : turn.why && CODEVALANCHE_START_REASONS[turn.why] ? t(CODEVALANCHE_START_REASONS[turn.why]) : null
            // An end nobody recorded is not guessed; for the Coordinator's turns no files are known.
            const end = turn.end === undefined ? null : turn.end === null ? t("studio.coordinator.usage.working") : turn.end !== "finished" ? ENDS[turn.end] ? t(ENDS[turn.end]) : null
              : turn.same ? t("studio.coordinator.usage.same") : turn.files ? t("studio.coordinator.usage.changed", { count: turn.files }) : turn.files === 0 ? t("studio.coordinator.usage.unchanged") : t(ENDS.finished)
            return <li key={turn.atMs ?? index} data-testid="thread-usage-turn" className="flex min-w-0 items-baseline justify-between gap-4 border-b border-[var(--cv-border-subtle)] py-2">
              <div className="min-w-0"><p>{why ?? t("studio.projects.resources.availability.unknown")}</p>
                <p className="text-platform-caption text-[var(--cv-fg-secondary)]">{[end, turn.atMs ? formatCodevalancheSettingsRelativeTime(new Date(turn.atMs).toISOString()) : null].filter(Boolean).join(" · ")}</p></div>
              <span className="shrink-0 tabular-nums">{tokens(turn.newTokens)}</span>
            </li>
          })}</ul>
          {!data.partialRows && data.total > data.turns.length ? <p className="text-[var(--cv-fg-muted)]">{t("studio.coordinator.usage.latest", { count: data.turns.length, total: data.total })}</p> : null}
        </div>}
    </DialogContent>
  </Dialog>
}
