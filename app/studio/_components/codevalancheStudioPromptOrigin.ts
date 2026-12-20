import { CODEVALANCHE_HARNESS_TURN_TITLE, CODEVALANCHE_RESTART_RESUME_TITLE } from "../../../lib/agent/codevalancheAgentHarnessTurn.ts"
import type { CodevalancheConversationPromptOrigin } from "../../../lib/codevalanche/workspace/workspaceConversationMessageAnnotations.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"

/** Only a server-marked canonical native user row is a synthetic opening. */
export function isCodevalancheStudioHarnessFallbackEntry(entry: {
  id: string; kind: string; relatedId?: string | null; promptOrigin?: string; promptBodyKind?: string
}): boolean {
  return entry.kind === "user" && Boolean(entry.relatedId)
    && entry.id === `message:desktop-run-user:${entry.relatedId}`
    && entry.promptOrigin === "harness_turn" && entry.promptBodyKind === "harness_turn_fallback"
}

/** SOL-24n 0021: a server-marked native user row of a turn Claude Code opened by itself, shown as an event line. */
export function isCodevalancheStudioHarnessTurnEntry(entry: {
  id: string; kind: string; relatedId?: string | null; promptOrigin?: string
}): boolean {
  return entry.kind === "user" && Boolean(entry.relatedId)
    && entry.id === `message:desktop-run-user:${entry.relatedId}` && entry.promptOrigin === "harness_turn"
}

/** The Lead's resume context is for the Lead: the person reads one line, never its JSON. */
export function describeCodevalancheStudioProjectsContextBody(body: string, promptOrigin?: CodevalancheConversationPromptOrigin): string | null {
  if (promptOrigin !== "projects" || !body.startsWith("{")) return null
  try {
    return (JSON.parse(body) as { origin?: unknown }).origin === "projects_context" ? studioT("studio.core.projectsContextResumed") : null
  } catch { return null }
}

/** Uses the same origin label for transcript rows and conversation search. Titles cannot claim Projects provenance. */
export function describeCodevalancheStudioPromptOrigin(
  role: string, title: string | null | undefined, promptOrigin?: CodevalancheConversationPromptOrigin,
): string | null {
  if (role !== "user") return null
  if (promptOrigin === "projects") return studioT("studio.core.projectsInputOrigin")
  if (title === CODEVALANCHE_RESTART_RESUME_TITLE) return studioT("studio.core.restartResumeOrigin")
  return promptOrigin === "harness_turn" || title === CODEVALANCHE_HARNESS_TURN_TITLE
    ? studioT("studio.core.harnessTurnOrigin") : null
}
