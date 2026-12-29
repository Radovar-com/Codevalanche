"use client"

import { useEffect, useState } from "react"
import { AnchoredPopover } from "@/components/ui/anchored-popover"
import { ChevronDown } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { formatCodevalancheSettingsRelativeTime } from "@/lib/localization/codevalancheSettingsLocalization"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { cn } from "@/lib/utils"
import { ProjectAnswerReceipts } from "./CodevalancheStudioProjectExchange"
import { CodevalancheStudioAnswerProof } from "./CodevalancheStudioAnswerProof"
import { useStudioArtifacts } from "./CodevalancheStudioArtifactsContext.tsx"
import { studioMessageRef } from "./codevalancheStudioRequestAnchor.ts"
import { resultVariants } from "./codevalancheStudioResultVersions.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { useCodevalancheStudioTeam } from "./codevalancheStudioTeamContext.tsx"
import { describeCodevalancheStudioTeamRow } from "./codevalancheStudioTeamText.ts"

/** What had happened in the thread when the Coordinator was told (`event_name` in the engine). */
const EVENT_WORDS: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  finished: "studio.coordinator.sources.finished", failed: "studio.coordinator.sources.failed", asked: "studio.coordinator.sources.asked",
  answered: "studio.coordinator.sources.answered", owner_wrote: "studio.coordinator.sources.ownerWrote", owner_action: "studio.coordinator.sources.ownerAction",
  file_conflict: "studio.coordinator.sources.fileConflict", check_stale: "studio.coordinator.sources.checkStale", merge_problem: "studio.coordinator.sources.mergeProblem",
  merged: "studio.coordinator.sources.merged", merge_waits: "studio.coordinator.sources.mergeWaits", silent: "studio.coordinator.sources.silent",
  long_step: "studio.coordinator.sources.longStep", peer: "studio.coordinator.sources.peer", watched: "studio.coordinator.sources.watched",
  app_signal: "studio.coordinator.sources.appSignal", project_message: "studio.coordinator.sources.projectMessage",
}

/**
 * F03: above an answer of the Coordinator, the threads it was told about before it wrote: also the reason it started.
 * The list is the one recorded with the delivery, never the threads that work now; beside each, how it stands now.
 */
export function CodevalancheStudioAnswerSources({ runId, part }: { runId: string; part?: "threads" | "actions" }) {
  const surface = useCodevalancheStudioCoordinator(), team = useCodevalancheStudioTeam()?.team, { t } = useCodevalancheStudioLocalization()
  const [list, setList] = useState<"closed" | "open">("closed"), results = useStudioArtifacts()
  const all = surface?.overview?.answerSources?.find(answer => answer.runId === runId)?.sources ?? []
  const sources = all.filter(source => source.event !== "project_message")
  const receipts = part !== "threads" && all.some(source => source.projectMessage?.kind === "sent") ? <ProjectAnswerReceipts sources={all} /> : null
  // Two of its threads that made the same file made two variants of it: the answer offers them side by side.
  const threads = new Set(sources.flatMap(source => source.conversationId ?? [])).size, several = threads > 1, wantVariants = results?.wantVariants
  useEffect(() => { if (several && part !== "threads") wantVariants?.() }, [several, wantVariants, part])
  if (!surface || !sources.length) return receipts
  const from = new Set(sources.map(source => source.conversationId))
  const variants = several ? resultVariants((results?.variantRows ?? []).filter(row => from.has(row.conversationId)))[0] : undefined
  const line = (source: typeof sources[number]) => {
    const row = team?.rows.find(row => row.conversationId === source.conversationId)
    return { then: source.event && EVENT_WORDS[source.event] ? t(EVENT_WORDS[source.event]!) : null,
      now: row ? t("studio.coordinator.sources.now", { state: describeCodevalancheStudioTeamRow(row, t, formatCodevalancheSettingsRelativeTime) })
        : source.agentId && source.conversationId && team ? t("studio.coordinator.sources.gone") : null }
  }
  return <>{receipts}<div className="flex flex-wrap empty:hidden">{part !== "actions" ? <AnchoredPopover side="top" openOnFocus
    className="max-w-(--radix-popper-available-width) max-h-[var(--radix-popper-available-height)]" open={list === "open"} onOpenChange={next => setList(next ? "open" : "closed")} testId="answer-sources-list" label={t("studio.coordinator.sources.title")}
    content={({ close }) => <div className="p-2">
      <p className="px-2 py-1 text-platform-caption font-medium text-[var(--cv-fg-muted)]">{t("studio.coordinator.sources.title")}</p>
      <ul className="max-h-80 overflow-y-auto">{sources.map((source, index) => {
        const { then, now } = line(source), time = formatCodevalancheSettingsRelativeTime(source.atMs)
        const words = <span className="grid min-w-0 flex-1 gap-0.5 text-start">
          <span className="truncate text-platform-label text-[var(--cv-fg)]"><bdi>{source.title || t("studio.coordinator.sources.project")}</bdi></span>
          <span className="text-platform-caption text-[var(--cv-fg-secondary)]">{[then, time].filter(Boolean).join(" · ")}</span>
          {now ? <span className="text-platform-caption text-[var(--cv-fg-muted)]">{now}</span> : null}</span>
        const face = "flex w-full min-w-0 rounded-cv-panel px-2 py-1.5"
        return <li key={`${source.agentId ?? "update"}-${index}`} data-event={source.event ?? undefined}>{source.conversationId
          ? <Button type="button" variant="unstyled" size="unstyled" className={cn("ui-hover-surface", face, PLATFORM_FOCUS_RING_INSET_CLASS)}
            onClick={() => { close(); surface.openThread(source.conversationId!, source.messageId ? studioMessageRef(source.messageId) : undefined) }}>{words}</Button> : <div className={face}>{words}</div>}</li>
      })}</ul></div>}>
    <Button type="button" variant="ghost" size="xs" data-testid="answer-sources" className="-ms-2 text-[var(--cv-fg-muted)]">{threads ? t("studio.coordinator.sources.threads", { count: threads }) : t("studio.coordinator.sources.title")}<ChevronDown aria-hidden className="size-3" /></Button>
  </AnchoredPopover> : null}{part !== "threads" ? <>
    {variants && results ? <Button type="button" variant="ghost" size="xs" data-testid="answer-compare-variants"
      onClick={() => results.compare({ a: { row: variants[0]!, version: null }, b: { row: variants[1]!, version: null }, chosen: "a" })}>{t("studio.coordinator.compare.variants")}</Button> : null}
    <CodevalancheStudioAnswerProof tasks={surface.overview?.tasks?.filter(task => from.has(task.conversationId)) ?? []} /></> : null}</div></>
}
