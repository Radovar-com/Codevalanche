"use client"

import type { CodevalancheAgentStudioProjection } from "@/lib/agent/codevalancheAgentStudioProjection"
import { buildCodevalancheRunStatusAnnouncement } from "./codevalancheStudioRunStatusAnnouncement"
import { useCodevalancheScreenReaderLevel } from "./codevalancheStudioScreenReaderPreference"

/**
 * The screen-reader channel for a run's lifecycle.
 *
 * WHY TWO REGIONS THAT ARE ALWAYS MOUNTED. A live region only announces text
 * that appears INSIDE a region the assistive technology was already watching.
 * A region rendered together with its first message — the obvious way to write
 * this, and the way the rest of the transcript is written — is silent for that
 * first message, which is the one that matters most. So both regions exist from
 * the moment the chat panel mounts and stay empty until there is news; only
 * their text changes.
 *
 * WHY TWO AND NOT ONE. A failure or an approval must interrupt whatever is
 * being read; "Working" must not. Politeness is a property of the region, not
 * of the message, so the only shape that gets both is two regions with fixed
 * politeness, with each message routed to the matching one and the other
 * blanked — which also stops a stale "Run failed" being re-read later.
 *
 * WHY THE INNER SPAN IS KEYED. Two consecutive runs that fail for the same
 * reason produce the same words. React would leave the text node untouched,
 * the DOM would not mutate, and the second failure would be announced to
 * nobody. Keying the span on the announcement's identity replaces the node
 * instead of editing it, so the same words about a different run are still news.
 *
 * WHY IT DOES NOT LIVE INSIDE THE TIMELINE. The response timeline is mounted
 * only while it has parts to draw, so a region inside it would appear at the
 * same instant as its first message — the exact failure above.
 */
export function CodevalancheStudioRunStatusAnnouncer(input: {
  projection: CodevalancheAgentStudioProjection | null
  isRunningAgent: boolean
  runningStatusLabel: string
}) {
  const announcement = buildCodevalancheRunStatusAnnouncement({
    projection: input.projection,
    isRunningAgent: input.isRunningAgent,
    runningStatusLabel: input.runningStatusLabel,
    level: useCodevalancheScreenReaderLevel(),
  })
  const polite = announcement && announcement.urgency === "polite" ? announcement : null
  const assertive = announcement && announcement.urgency === "assertive" ? announcement : null

  return (
    <>
      <p
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="codevalanche-run-status-announcer-polite"
      >
        {polite ? <span key={polite.key}>{polite.message}</span> : null}
      </p>
      <p
        className="sr-only"
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        data-testid="codevalanche-run-status-announcer-assertive"
      >
        {assertive ? <span key={assertive.key}>{assertive.message}</span> : null}
      </p>
    </>
  )
}
