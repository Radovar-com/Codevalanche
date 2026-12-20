/**
 * CAN THIS MODELS ANSWER CARRY ITS READER UNTIL THE BOOT IS OVER? (#34)
 *
 * The models route serves the boot from the previous run's snapshot and parks
 * the discovery behind it until the shell reports `studio.interactive`. That is
 * only safe while the snapshot can serve the composer: `studio.interactive`
 * needs a prompt Send can take, and Send needs the selected model as a runnable
 * row of the catalog. A snapshot that lost the row (10 Oct: a catalog without
 * Codex) made the two wait on each other until the 20 s ceiling, on every boot.
 *
 * So the composer names the model it holds (`?selected=<id>`), and the route
 * starts the discovery at once when the answer it is about to serve does not
 * hold that selection. A reader that names nothing is held by the answer's own
 * default, or by any runnable row when there is no default.
 *
 * The renderer request and model discovery share this normalized selection.
 * The Rust models route reads the query and checks its own answer.
 */

export const CODEVALANCHE_DESKTOP_MODELS_SELECTED_QUERY = "selected"

/** Longer than any model id a catalog publishes; anything past it is not one. */
const SELECTED_MODEL_ID_MAX_LENGTH = 512

/** The concrete model id a reader holds, or null for none and for `auto`. */
export function normalizeCodevalancheDesktopModelsSelectedModelId(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed || trimmed === "auto" || trimmed.length > SELECTED_MODEL_ID_MAX_LENGTH) return null
  return trimmed
}
