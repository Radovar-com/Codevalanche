import { formatCodevalancheCompactTokens } from "../../../lib/localization/codevalancheDisplayFormat.ts"
import type { CodevalancheAgentRunNarration, CodevalancheAgentRunNotice } from "../../../lib/agent/codevalancheAgentRunStepModel.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"

/** Each code a run may carry, and the sentence that says it (17 languages). */
const RUN_NOTICE_SENTENCES: Record<CodevalancheAgentRunNotice, CodevalancheStudioLocaleKey> = {
  // 1.1.90.3: the launch could not write its owner-only settings; Claude Code started without the person's servers.
  connectors_unavailable: "studio.steps.notice.connectorsUnavailable",
}

/** A run notice, in the person's language. */
function describeCodevalancheAgentRunNotice(notice: CodevalancheAgentRunNotice): string {
  return studioT(RUN_NOTICE_SENTENCES[notice])
}

/**
 * UPF 1.5, review E1-BUDGET F9: the run's own step or token limit, warned or
 * reached, in the person's language ("Close to this run's step limit: 8,000 of
 * 10,000. The limit only informs; the run keeps going."). Only a conversation
 * kept from before 17 Oct 2026 holds one: no setting makes a limit any more, so
 * the words never say where to change it. n10 I2: nor that the run was stopped.
 */
function describeCodevalancheAgentRunLimitNote(note: NonNullable<CodevalancheAgentRunNarration["runLimit"]>): string {
  if (note.scope === "workspace") { // UPF S4: the token budget the person set on the project
    const counts = { current: formatCodevalancheCompactTokens(note.current), limit: formatCodevalancheCompactTokens(note.limit) }
    return studioT(note.severity === "blocked" ? "studio.steps.workspaceBudget.tokensReached" : "studio.steps.workspaceBudget.tokensWarning", counts)
  }
  if (note.metric === "steps") {
    return studioT(note.severity === "blocked" ? "studio.steps.runLimit.stepsReached" : "studio.steps.runLimit.stepsWarning", { current: note.current, limit: note.limit })
  }
  return studioT(note.severity === "blocked" ? "studio.steps.runLimit.tokensReached" : "studio.steps.runLimit.tokensWarning", {
    current: formatCodevalancheCompactTokens(note.current),
    limit: formatCodevalancheCompactTokens(note.limit),
  })
}

/** What a `warning` of the run says on screen. */
export function describeCodevalancheAgentRunWarning(narration: Pick<CodevalancheAgentRunNarration, "runLimit" | "notice" | "text">): string {
  if (narration.runLimit) return describeCodevalancheAgentRunLimitNote(narration.runLimit)
  return narration.notice ? describeCodevalancheAgentRunNotice(narration.notice) : narration.text
}
