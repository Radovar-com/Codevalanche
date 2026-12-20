// Relative on purpose: the node test runner resolves this module directly, where the "@/" alias does not exist.
import {
  translateCodevalancheStudio as studioT,
  type CodevalancheStudioLocaleKey,
} from "../../../lib/localization/codevalancheStudioLocalization.ts"

/**
 * The live labels that are written, stored and compared as English tokens, and
 * the bundle key that says each in the reader's language.
 *
 * English stays the identity of the label: the stream handlers store it
 * (`runningStatusLabel`), `GENERIC_RUNNING_STATUS_LABELS` and the
 * de-duplication in `formatRunningDetail` compare it, and the announcer keys
 * on it. Writing translated text there would silently stop those comparisons
 * matching, and would leave a label stuck in the language it was written in. So
 * the key is looked up only where the text reaches the screen or a screen
 * reader. A label that is not listed here is the harness's own text and is
 * never rewritten (live defect #18, 10 Oct 2026).
 */
/**
 * The label of the assistant row written after an answered question. It is sent
 * to the server with the row, so it is stored as this English token (persisted
 * bytes are never written in the reader's language) and translated on screen.
 */
export const CODEVALANCHE_CONTINUED_AFTER_ANSWER_LABEL = "Continued after your answer"

const LIVE_STATUS_LABEL_KEYS: ReadonlyMap<string, CodevalancheStudioLocaleKey> = new Map([
  ["Starting desktop agent", "studio.liveStatus.startingAgent"],
  ["Cancelling native harness run", "studio.liveStatus.cancellingNativeRun"],
  ["Receiving response", "studio.core.receivingResponse"],
  ["Canceling", "studio.liveStatus.canceling"],
  ["Canceled", "studio.core.agentPlanHeaderCanceled"],
  ["Working", "studio.liveStatus.working"],
  // Written by the run event handlers and the projection (live register #84).
  ["Planning run", "studio.liveStatus.planningRun"],
  ["Running desktop agent", "studio.liveStatus.runningDesktopAgent"],
  ["Verifying changes", "studio.liveStatus.verifyingChanges"],
  ["Running tool", "studio.liveStatus.runningTool"],
  ["Plan ready", "studio.liveStatus.planReady"],
  ["Preparing review", "studio.liveStatus.preparingReview"],
  ["Checks complete", "studio.liveStatus.checksComplete"],
  ["Waiting for permission", "studio.liveStatus.waitingForPermission"],
  ["Waiting to verify", "studio.liveStatus.waitingToVerify"],
  ["Permission granted", "studio.liveStatus.permissionGranted"],
  ["Verification allowed", "studio.liveStatus.verificationAllowed"],
  ["Reviewing changes", "studio.liveStatus.reviewingChanges"],
  ["Applying changes", "studio.liveStatus.applyingChanges"],
  ["Waiting for approval", "studio.liveStatus.waitingForApproval"],
  ["Starting workspace run", "studio.liveStatus.startingWorkspaceRun"],
  ["Done", "studio.core.done"],
  ["Run failed", "studio.runPlan.failed"],
  ["Finished", "studio.core.subagentFinished"],
  // A Studio annotation row's label, persisted with the row (#86, #90): stored in English, painted here.
  [CODEVALANCHE_CONTINUED_AFTER_ANSWER_LABEL, "studio.runFlow.continuedAfterAnswer"],
])

/** `<words>`, its trailing dots, and the " · <speed>" a local engine appends. */
const LIVE_STATUS_LABEL_SHAPE = /^(.*?)(\.*)( · .+)?$/u

/**
 * The reader's words for a stored English live label. What surrounds the words
 * -- the trailing dots and a local engine's " · 20 tok/s" -- is kept as it was
 * written; text that is not one of the listed tokens comes back as it is.
 */
export function localizeCodevalancheLiveStatusLabel(label: string): string {
  const shape = LIVE_STATUS_LABEL_SHAPE.exec(label)
  const key = shape ? LIVE_STATUS_LABEL_KEYS.get(shape[1] ?? "") : undefined
  return shape && key ? `${studioT(key)}${shape[2] ?? ""}${shape[3] ?? ""}` : label
}
