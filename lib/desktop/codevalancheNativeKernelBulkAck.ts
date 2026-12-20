export type CodevalancheKernelBulkAck =
  | { readonly type: "bulk_accepted"; readonly transfer: string; readonly chunkBytes: number }
  | { readonly type: "bulk_progress"; readonly transfer: string; readonly seq: number; readonly receivedBytes: number }
  | { readonly type: "bulk_completed"; readonly transfer: string; readonly totalBytes: number; readonly sha256: string }
  | { readonly type: "bulk_refused"; readonly transfer: string; readonly code: string; readonly detail: string }

const BULK_TRANSFER_ID = /^[A-Za-z0-9._-]{1,64}$/
const SHA256_HEX = /^[a-f0-9]{64}$/
const BULK_ERROR_CODES = new Set(["too_large", "too_many_transfers", "duplicate_transfer", "unknown_transfer", "invalid_transfer_id", "invalid_digest", "out_of_order", "malformed_chunk", "chunk_too_large", "size_overrun", "size_underrun", "digest_mismatch", "aborted"])
function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}
function isUint32(value: unknown): value is number {
  return isSafeNonNegativeInteger(value) && value <= 4294967295
}

/** Fail-closed reader for acknowledgements emitted by Rust's `BulkReceiver`. */
export function readCodevalancheKernelBulkAck(value: unknown): CodevalancheKernelBulkAck | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const transfer = typeof raw.transfer === "string" && BULK_TRANSFER_ID.test(raw.transfer)
    ? raw.transfer
    : null
  if (!transfer) return null
  if (raw.type === "bulk_accepted") {
    if (!isUint32(raw.chunkBytes) || raw.chunkBytes < 1) return null
    return { type: raw.type, transfer, chunkBytes: raw.chunkBytes }
  }
  if (raw.type === "bulk_progress") {
    if (!isUint32(raw.seq) || !isSafeNonNegativeInteger(raw.receivedBytes)) return null
    return { type: raw.type, transfer, seq: raw.seq, receivedBytes: raw.receivedBytes }
  }
  if (raw.type === "bulk_completed") {
    if (!isSafeNonNegativeInteger(raw.totalBytes)) return null
    if (typeof raw.sha256 !== "string" || !SHA256_HEX.test(raw.sha256)) return null
    return { type: raw.type, transfer, totalBytes: raw.totalBytes, sha256: raw.sha256 }
  }
  if (raw.type === "bulk_refused") {
    if (typeof raw.code !== "string" || !BULK_ERROR_CODES.has(raw.code)) return null
    if (typeof raw.detail !== "string") return null
    return { type: raw.type, transfer, code: raw.code, detail: raw.detail }
  }
  return null
}
