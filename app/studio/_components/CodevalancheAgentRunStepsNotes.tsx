import { FoldVertical } from "@/components/ui/icons"
import { parseCodevalancheNativeCompactionNote, type CodevalancheAgentRunStepsSnapshot } from "@/lib/agent/codevalancheAgentRunSteps"
import { formatCodevalancheCompactTokens } from "../../../lib/localization/codevalancheDisplayFormat.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheAgentRunStepsView } from "./codevalancheAgentRunStepsStore"

/** The quiet lines beside a turn's steps: some of them could not be read, and what was compacted. */
export function AgentRunStepsNotes({ view, expanded }: { view: CodevalancheAgentRunStepsView; expanded: boolean }) {
  return (
    <>
      {view.loadState === "error" && view.source === "fetched" ? <span role="status">{studioT("studio.remaining.partial")}</span> : null}
      {expanded ? null : <AgentRunCompactionMarkers snapshot={view.snapshot} />}
    </>
  )
}

/**
 * #141 (12 Oct 2026): a compaction the harness reported is said in the
 * conversation, not only inside the folded steps: Claude Code compacted the
 * owner's session three times and nothing on screen said so. Folded, each one
 * is a quiet line under the steps' header; opened, it sits among the steps.
 */
export function AgentRunCompactionMarkers({ snapshot }: { snapshot: CodevalancheAgentRunStepsSnapshot | null }) {
  const compactions = (snapshot?.narration ?? []).filter((item) => item.kind === "compaction")
  if (compactions.length === 0) return null
  return (
    <ul className="mt-1 space-y-1" data-testid="codevalanche-agent-run-compaction-markers">
      {compactions.map((item) => (
        <li key={item.id} data-testid="codevalanche-agent-run-compaction-marker" className="flex items-center gap-2 px-2 text-platform-caption leading-normal text-[var(--cv-fg-muted)]">
          <FoldVertical aria-hidden="true" className="size-[var(--cv-icon)] shrink-0" />
          <p className="min-w-0 flex-1 break-words">{describeCodevalancheNativeCompaction(item.text)}</p>
        </li>
      ))}
    </ul>
  )
}

/**
 * F5: "Context compacted automatically · 154,000 tokens before", from what the harness reported.
 * #141: with what it left too, "Context compacted automatically (367k → 10k)".
 */
export function describeCodevalancheNativeCompaction(text: string): string {
  const note = parseCodevalancheNativeCompactionNote(text)
  const label = studioT(note.trigger === "auto" ? "studio.steps.compaction.auto"
    : note.trigger === "manual" ? "studio.steps.compaction.manual" : "studio.steps.compaction")
  if (note.tokensBefore !== null && note.tokensAfter !== null) {
    return studioT("studio.steps.compaction.fromTo", { label, before: formatCodevalancheCompactTokens(note.tokensBefore), after: formatCodevalancheCompactTokens(note.tokensAfter) })
  }
  if (note.tokensAfter !== null) return `${label} · ${studioT("studio.steps.compaction.tokensAfter", { tokens: note.tokensAfter })}`
  return note.tokensBefore === null ? label
    : `${label} · ${studioT("studio.steps.compaction.tokensBefore", { tokens: note.tokensBefore })}`
}
