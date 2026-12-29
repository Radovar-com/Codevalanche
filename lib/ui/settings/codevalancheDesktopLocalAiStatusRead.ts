import { studioRequest, type StudioRequestFetch } from "../../client-runtime/studioRequest.ts"
import { readLocalStatusDisplay } from "../../generated/contracts/workspace-routes/local-ai-status-display.ts"
import { codevalancheDesktopLocalAiRequests } from "../../generated/contracts/workspace-routes/index.ts"

/**
 * The Local AI section's status read, handed to the status resource.
 *
 * The 15 s limit matters here: the resource keeps ONE read in flight and
 * every later read (the 5 s download poll too) joins it, so a read that never
 * answered froze the download's percent until the app restarted.
 *
 * No answer at all rejects, as fetch always did, so the panel keeps its last
 * known facts with the error beside them. An HTTP failure still carries
 * the recognized public status fields alongside its reason; the panel applies them and
 * shows the error beside them, so the transport verdict is folded into `ok`.
 */
export async function readCodevalancheDesktopLocalAiStatus(
  fetchImpl?: StudioRequestFetch,
) {
  const result = await studioRequest<unknown>(codevalancheDesktopLocalAiRequests.GET().path, {
    cache: "no-store",
    ...(fetchImpl ? { fetchImpl } : {}),
  })
  if (!result.ok && result.failure === "timeout") throw new DOMException("The operation timed out.", "TimeoutError")
  if (!result.ok && (result.failure === "network" || result.failure === "aborted")) throw new TypeError("Failed to fetch")
  return readLocalStatusDisplay(result.ok, result.status, result.body)
}
