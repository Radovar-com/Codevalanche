/**
 * The model-window reading the client keeps. The app's answer, for the model
 * list and for a handoff alike, is the native `models/model_window.rs`, which
 * alone reads the list of declared windows. The source says who gave the number:
 *
 *   native   the harness's own number: live, or from its own model catalog.
 *   learned  what the same harness reported for the same model at the end of an
 *            earlier turn.
 *   harness_default  nothing above names the model, so the harness runs it at
 *            its own default window.
 *   estimate no number at all; the caller budgets against its conservative default.
 */
export type CodevalancheResolvedModelWindow = {
  readonly windowTokens: number | null
  readonly maxOutputTokens: number | null
  readonly source: "native" | "learned" | "harness_default" | "estimate"
}
