"use client"
import { MessageSquare } from "@/components/ui/icons"
import { EventGroup } from "@/components/ui/event-group"
import { EventLine } from "@/components/ui/event-line"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { CodevalancheStudioProjectsAgentMention } from "./CodevalancheStudioProjectsAgentMention.tsx"
import { eventTime } from "./CodevalancheStudioCoordinatorEventRow.tsx"
import { plainCodevalancheAgentReport, type CodevalancheStudioAgentReport } from "./transcript/codevalancheAgentReportTurns.ts"

/** Names shown in the folded line before "+N". */
const NAMES_SHOWN = 3

/**
 * The agents' reports to the Coordinator, folded into one quiet line in the
 * Coordinator's chat (Maintainer, 16 Nov 2026, from Claude's project chat): the
 * reports are what the agents told the Coordinator; the owner reads the
 * Coordinator's own summary. The line names who reported and opens in place
 * to one event line per report (the agent's live name, its words on one
 * line with "Show all"). Each agent's full conversation stays in its tab.
 */
export function CodevalancheStudioAgentReportsGroup(input: { reports: readonly CodevalancheStudioAgentReport[] }) {
  const { t } = useCodevalancheStudioLocalization()
  const { reports } = input
  const names: string[] = []
  const seen = new Set<string>()
  for (const report of reports) {
    if (seen.has(report.from.conversationId)) continue
    seen.add(report.from.conversationId)
    names.push(report.from.title.trim() || t("studio.coordinator.reports.untitled"))
  }
  const shown = names.slice(0, NAMES_SHOWN).join(", ")
  const more = names.length - NAMES_SHOWN
  const nameList = more > 0 ? `${shown} ${t("studio.coordinator.reports.more", { count: more })}` : shown
  const last = reports[reports.length - 1]?.createdAt ?? null
  return <div data-testid="agent-reports-group" data-count={reports.length}>
    {reports.map(report => <span key={report.anchorId} id={report.anchorId} aria-hidden className="block" />)}
    <EventGroup icon={<MessageSquare />} time={eventTime(last, false)} timeLabel={eventTime(last, true)}
      summary={t("studio.coordinator.reports.summary", { count: names.length, names: nameList })}>
      {reports.map(report => <EventLine key={report.anchorId} data-testid="agent-report-line" data-conversation-id={report.from.conversationId}
        icon={<MessageSquare />} time={eventTime(report.createdAt, false)} timeLabel={eventTime(report.createdAt, true)}
        quote={<bdi>{plainCodevalancheAgentReport(report.body)}</bdi>}
        showAllLabel={t("studio.coordinator.fromBox.showAll")} showLessLabel={t("studio.coordinator.fromBox.showLess")}>
        <span className="font-medium text-[var(--cv-fg)]"><CodevalancheStudioProjectsAgentMention conversationId={report.from.conversationId}>{report.from.title}</CodevalancheStudioProjectsAgentMention></span>:
      </EventLine>)}
    </EventGroup>
  </div>
}
