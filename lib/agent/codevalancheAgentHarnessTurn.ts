/**
 * F3 follow-up (live #14 fidelity, 10 Oct 2026): a turn Claude Code starts by
 * itself. A background command or agent it started ends after the turn, and,
 * as in the terminal, the CLI reacts without a message from the person
 * (measured on claude.exe 2.1.296: `task_notification` → `system/init` → the
 * model's words → `result` with `origin.kind: "task-notification"`).
 *
 * Codevalanche runs that reaction as a run of its own. Its opening row is the
 * harness's own notice, never the person's words, and these two marks say so:
 * the server writes them, the view labels the row from them.
 */

/** The `external_agent.run` input field that marks a run Claude Code started by itself. */
export const CODEVALANCHE_HARNESS_TURN_INPUT_FIELD = "harnessTurn"
/** Reserved native input mark: the opening was generated because the CLI supplied no notice. */
const CODEVALANCHE_HARNESS_TURN_FALLBACK_INPUT_FIELD = "harnessTurnPromptFallback"

/** The stored title of that run's opening row. Never shown: the view labels the row from it. */
export const CODEVALANCHE_HARNESS_TURN_TITLE = "Harness turn"

/** R4 (1.1.69.8): the stored title of the opening row of the turn Codevalanche starts after a restart stopped the agent's work ("Reia singură"). The view labels it as the app's, never the person's. */
export const CODEVALANCHE_RESTART_RESUME_TITLE = "Restart resume"

/** True for the tool input of a run Claude Code started by itself. */
export function isCodevalancheHarnessTurnInput(input: unknown): boolean {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    && (input as Record<string, unknown>)[CODEVALANCHE_HARNESS_TURN_INPUT_FIELD] === true
}

export function isCodevalancheHarnessTurnFallbackInput(input: unknown): boolean {
  return isCodevalancheHarnessTurnInput(input)
    && (input as Record<string, unknown>)[CODEVALANCHE_HARNESS_TURN_FALLBACK_INPUT_FIELD] === true
}
