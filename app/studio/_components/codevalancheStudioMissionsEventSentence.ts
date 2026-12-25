import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"
import type { CodevalancheMessageValues } from "../../../lib/localization/codevalancheLocaleMessages.ts"
import { codevalancheStudioMergeSentence } from "./codevalancheStudioMergeCardModel.ts"
import type { CodevalancheMissionsEvent } from "./codevalancheStudioPeerMessagePresentation.ts"
import { codevalancheStudioRemoteLine } from "./codevalancheStudioRemoteLine.ts"

/** The sentence of an event line; `agent` stands where the agent is named (the chat puts its live pill there). */
export function codevalancheStudioMissionsEventSentence(
  event: CodevalancheMissionsEvent, agent: string, t: (key: CodevalancheStudioLocaleKey, values?: CodevalancheMessageValues) => string,
): string {
  const merge = event.merge
  const key = event.key === "mergeWaiting" && merge?.reason === "detached" ? "mergeWaitingDetached"
    : event.key === "mergeWaiting" && merge?.reason === "identity" ? "mergeWaitingIdentity"
    : event.key === "mergeWaiting" && merge?.reason && merge.reason !== "dirty" ? "mergeWaitingOther"
    // Only work made again on a target that moved on is merged by itself after its check; other ready work waits for the owner's card.
    : event.key === "mergeReady" && !merge?.remade ? "mergeWaitingOther"
    : event.key === "mergeHeld" && merge?.reason === "committed" ? "mergeHeldCommitted"
    : event.key === "mergeHeld" && merge?.reason === "hooks" ? "mergeHeldHooks"
    : event.key === "mergeHeld" && merge?.reason === "outside" ? "mergeHeldOutside"
    : event.key === "mergeHeld" && merge?.reason === "nobase" ? "mergeHeldNoBase"
    : event.key === "mergeHeld" && merge?.reason === "collision" ? "mergeHeldCollision"
    : event.key === "merged" || event.key === "mergeConflict" ? codevalancheStudioMergeSentence(event.key, merge?.branch) : event.key
  return t(`studio.coordinator.event.${key}`, { agent, to: event.toTitle ?? "", text: event.text ?? "",
    status: codevalancheStudioRemoteLine(event.remote).map(line => t(line.key, line.values)).join(" · "),
    branch: merge?.branch ?? "", target: merge?.target ?? "", files: merge?.files.join(", ") ?? "",
    path: event.file?.path ?? "", turn: String(event.file?.turn ?? "") })
}
