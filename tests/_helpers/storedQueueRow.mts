const at = "2026-12-24T10:00:00.000Z"

/** A waiting message as the engine stores it. A test names only the columns it is about. */
export function storedQueueRow<T extends { rowId: string; payload: Record<string, unknown> }>(row: T) {
  return { snapshotSha256: "a".repeat(64), actor: "owner-fixture", createdAt: at, updatedAt: at, idempotencyKey: row.rowId,
    ...row, payload: { createdAt: at, ...row.payload } }
}
