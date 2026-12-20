import { createHash } from "node:crypto"
import {
  canonicalCodevalancheRecoveryJson,
  normalizeCodevalancheSessionSnapshot,
  type CodevalancheSessionSnapshot,
  type CodevalancheSessionSnapshotDegradation,
} from "./sessionSnapshotContract.ts"

const ENVELOPE_VERSION = 1 as const

export type CodevalancheSessionSnapshotGenerationReason =
  | "missing"
  | "unreadable"
  | "checksum_mismatch"
  | "refused"

/** Records written before profiles existed were all Guest's. */
const CODEVALANCHE_SESSION_SNAPSHOT_GUEST_TENANT_ID = "local-dev"

export function belongsToScope(snapshot: CodevalancheSessionSnapshot, scopeTenantId: string | null): boolean {
  if (!scopeTenantId) return true
  return (snapshot.tenantId ?? CODEVALANCHE_SESSION_SNAPSHOT_GUEST_TENANT_ID) === scopeTenantId
}

export type GenerationRead =
  | {
      readonly ok: true
      readonly snapshot: CodevalancheSessionSnapshot
      readonly degraded: readonly CodevalancheSessionSnapshotDegradation[]
    }
  | { readonly ok: false; readonly reason: CodevalancheSessionSnapshotGenerationReason }

export function decodeGeneration(raw: string): GenerationRead {
  // A zero-length file is what a crash between create and write leaves behind.
  // It is not JSON and it is not a session; treat it as the torn write it is.
  if (!raw.trim()) return { ok: false, reason: "unreadable" }

  let envelope: unknown
  try {
    envelope = JSON.parse(raw)
  } catch {
    return { ok: false, reason: "unreadable" }
  }
  if (!isPlainObject(envelope) || envelope.v !== ENVELOPE_VERSION || typeof envelope.checksum !== "string" || !Object.hasOwn(envelope, "snapshot")) {
    return { ok: false, reason: "unreadable" }
  }
  if (checksumOf(envelope.snapshot) !== envelope.checksum) {
    return { ok: false, reason: "checksum_mismatch" }
  }
  const decoded = normalizeCodevalancheSessionSnapshot(envelope.snapshot)
  if (!decoded.ok) return { ok: false, reason: "refused" }
  return { ok: true, snapshot: decoded.snapshot, degraded: decoded.degraded }
}

export function buildEnvelope(snapshot: CodevalancheSessionSnapshot) {
  return { v: ENVELOPE_VERSION, checksum: checksumOf(snapshot), snapshot }
}

function checksumOf(snapshot: unknown): string {
  return createHash("sha256").update(canonicalCodevalancheRecoveryJson(snapshot)).digest("hex")
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
