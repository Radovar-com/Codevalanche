/**
 * #120 (owner, 11 Oct 2026): "Default (from the harness settings)".
 *
 * Every harness's model picker carries one row that names no model at all: the
 * run launches exactly what the terminal launches, so the harness's own
 * settings choose (Claude Code `settings.json` `model`, Codex `config.toml`
 * `model`, Gemini's settings). The row is a selection like any other -- it is
 * stored on the conversation, carried as the app's last choice (Q22) and bound
 * to its connection -- but it is NOT a model id and never reaches a CLI: the
 * launch doors turn it back into "no model" (Claude Code: no `--model`; Codex:
 * no `model` on `thread/start` / `turn/start`; Gemini: no `--model`).
 *
 * The bare id cannot collide with a native model id or alias, and it is not
 * `<driver>:default`, which executable admission drops as a placeholder.
 * Same pattern as the permission sentinel of #54
 * (`CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID`).
 */
export const CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID = "codevalanche-harness-default"

/** The picker label; the harness's own setting decides what it runs. */
export const CODEVALANCHE_HARNESS_DEFAULT_MODEL_LABEL = "Default (from the harness settings)"

/** True for the bare id and for any `<driver>:` spelling of it. */
export function isCodevalancheHarnessDefaultModelId(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false
  const trimmed = value.trim()
  if (!trimmed) return false
  const separator = trimmed.indexOf(":")
  const bare = separator >= 0 ? trimmed.slice(separator + 1) : trimmed
  return bare.toLowerCase() === CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID
}

/** Historical queued defaults stay readable, but cannot acquire a new delivery. */
export function isCodevalancheLegacyDefaultQueuePayload(payload: { modelId?: string; modelChoice?: unknown }): boolean {
  const choice = payload.modelChoice
  return isCodevalancheHarnessDefaultModelId(payload.modelId)
    || Boolean(choice && typeof choice === "object" && "modelId" in choice
      && typeof choice.modelId === "string" && isCodevalancheHarnessDefaultModelId(choice.modelId))
}

/** What a launch door hands its CLI: the harness default becomes no model at all. */
export function resolveCodevalancheHarnessModelForLaunch(model: string | null | undefined): string | undefined {
  if (typeof model !== "string" || !model.trim() || isCodevalancheHarnessDefaultModelId(model)) return undefined
  return model
}
