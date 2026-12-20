import { nextRunAfter } from "../../../lib/desktop/codevalancheDesktopAutomationSchedule.ts"
import type { CodevalancheDesktopAutomationTrigger } from "../../../lib/desktop/codevalancheDesktopAutomationTypes.ts"
import type { ProjectsRoutineProposal } from "../../../lib/projects/codevalancheProjectsView.ts"

/**
 * n10 I3 (Maintainer A4, 15 Nov): a scheduled task the Coordinator proposes, as the owner's card shows it. Pure.
 * The schedule is the existing automation engine's own trigger (I3.3), so the card says it in the same words
 * and computes the next runs with the same clock rules (DST included) as Automations.
 */
export type RoutineProposalCard = { key: string; requestId: string; title: string; prompt: string
  trigger: Extract<CodevalancheDesktopAutomationTrigger, { type: "schedule" }> }

const PRESETS = new Set(["hourly", "daily", "weekdays", "weekly"])
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0

/** The open proposals whose schedule this version reads; any other is not shown as something to approve. */
export function codevalancheStudioRoutineProposalCards(proposals: readonly unknown[] | null | undefined): RoutineProposalCard[] {
  return (proposals ?? []).flatMap(row => {
    const proposal = row as Partial<ProjectsRoutineProposal> | null
    if (!proposal || proposal.state !== "open" || !text(proposal.requestId) || !text(proposal.title) || !text(proposal.prompt)) return []
    const schedule = proposal.schedule as { preset?: unknown; time?: unknown; weekday?: unknown } | undefined
    if (!schedule || typeof schedule.preset !== "string" || !PRESETS.has(schedule.preset)) return []
    if (schedule.time !== undefined && (typeof schedule.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/u.test(schedule.time))) return []
    if (schedule.weekday !== undefined && (typeof schedule.weekday !== "number" || !Number.isInteger(schedule.weekday) || schedule.weekday < 1 || schedule.weekday > 7)) return []
    const trigger = { type: "schedule", preset: schedule.preset, ...typeof schedule.time === "string" ? { time: schedule.time } : {},
      ...typeof schedule.weekday === "number" ? { weekday: schedule.weekday } : {} } as RoutineProposalCard["trigger"]
    return [{ key: `routine:${proposal.requestId}`, requestId: proposal.requestId, title: proposal.title.trim(), prompt: proposal.prompt, trigger }]
  })
}

/** The next `count` runs after `nowMs`, in the owner's time zone, as instants (ms). */
export function codevalancheStudioRoutineNextRuns(trigger: CodevalancheDesktopAutomationTrigger, nowMs: number, timeZone: string, count = 3): number[] {
  const runs: number[] = []
  let cursor = nowMs
  while (runs.length < count) {
    const next = nextRunAfter(trigger, cursor, timeZone)
    if (next === null || next <= cursor) break
    runs.push(next); cursor = next
  }
  return runs
}
