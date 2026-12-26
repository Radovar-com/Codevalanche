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
  if (!body || typeof body !== "object" || Array.isArray(body)) return failed
  if ("error" in body && typeof body.error === "string" && body.error) {
    return { state: "failed", reason: body.error }
  }
  if (!response.ok || response.status !== 200 || !("ok" in body) || body.ok !== true ||
      !("state" in body) || ("error" in body && body.error != null)) return failed
  if (body.state === "saved") {
    if (!("revision" in body) || body.revision !== sent.revision ||
        !("savedAt" in body) || body.savedAt !== sent.savedAt) return failed
    return { state: "saved", revision: sent.revision, savedAt: sent.savedAt }
  }
  if ((body.state !== "stale" && body.state !== "conflict") || !("stored" in body)) return failed
  const decoded = normalizeCodevalancheSessionSnapshot(body.stored)
  if (!decoded.ok) return failed
  const stored = decoded.snapshot
  if (body.state === "stale") {
    return stored.writerId === sent.writerId && stored.revision >= sent.revision
      ? { state: "stale", stored }
      : failed
  }
  if (stored.writerId === sent.writerId) return failed
  if (!("earlierRun" in body)) return { state: "conflict", stored }
  return typeof body.earlierRun === "boolean"
    ? { state: "conflict", stored, earlierRun: body.earlierRun }
    : failed
}
