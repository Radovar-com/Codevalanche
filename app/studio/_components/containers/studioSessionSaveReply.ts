import { readSnapshotReceipt } from "../../../../lib/generated/contracts/workspace-routes/session-recovery.ts"
import {
  normalizeCodevalancheSessionSnapshot,
  type CodevalancheSessionSnapshot,
} from "../../../../lib/codevalanche/recovery/sessionSnapshotContract.ts"
import type { CodevalancheSessionSnapshotSave } from "../../../../lib/codevalanche/recovery/sessionSnapshotStore.ts"

export function readSessionSaveReply(
  response: Pick<Response, "ok" | "status">,
  body: unknown,
  sent: Pick<CodevalancheSessionSnapshot, "revision" | "savedAt" | "writerId">,
): CodevalancheSessionSnapshotSave {
  const failed: CodevalancheSessionSnapshotSave = { state: "failed", reason: "save_failed" }
  const receipt = readSnapshotReceipt(response, body)
  if (receipt.state === "failed") return receipt
  if (receipt.state === "saved") {
    if (receipt.revision !== sent.revision || receipt.savedAt !== sent.savedAt) return failed
    return { state: "saved", revision: sent.revision, savedAt: sent.savedAt }
  }
  const decoded = normalizeCodevalancheSessionSnapshot(receipt.stored)
  if (!decoded.ok) return failed
  const stored = decoded.snapshot
  if (receipt.state === "stale") {
    return stored.writerId === sent.writerId && stored.revision >= sent.revision
      ? { state: "stale", stored }
      : failed
  }
  if (stored.writerId === sent.writerId) return failed
  if (!("earlierRun" in receipt)) return { state: "conflict", stored }
  return typeof receipt.earlierRun === "boolean"
    ? { state: "conflict", stored, earlierRun: receipt.earlierRun }
    : failed
}
