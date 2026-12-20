import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import { getEnvironment } from "../../../../../lib/config/environment.ts"
import path from "node:path"

import { fingerprintCodevalancheDesktopUsageCredential } from "../../../../../lib/desktop/codevalancheDesktopUsageStore.ts"

export type CodevalancheDesktopClaudeCliVerificationState =
  | "missing"
  | "unverified"
  | "verified"
  | "invalid"

/**
 * N33 (F1, F4): why the published Claude verdict is what it is. The first six
 * are ANSWERS about the credential; the rest say only that no answer came, and
 * none of those may ever be shown as "Sign in". Codes only: never an account,
 * a path or a fingerprint.
 */
const CODEVALANCHE_DESKTOP_CLAUDE_CLI_UNANSWERED_REASONS = [
  "timeout",
  "spawn_failed",
  "no_answer",
  "credential_changed",
  "not_yet_verified",
  "authority_stale",
  "probe_error",
] as const

export type CodevalancheDesktopClaudeCliVerdictReason =
  | "verified"
  | "not_installed"
  | "credential_missing"
  | "signed_out"
  | "run_refused"
  | "disqualified"
  | typeof CODEVALANCHE_DESKTOP_CLAUDE_CLI_UNANSWERED_REASONS[number]

export function isCodevalancheDesktopClaudeCliVerdictUnanswered(
  reason: CodevalancheDesktopClaudeCliVerdictReason | null | undefined,
): boolean {
  return typeof reason === "string"
    && (CODEVALANCHE_DESKTOP_CLAUDE_CLI_UNANSWERED_REASONS as readonly string[]).includes(reason)
}

export const CODEVALANCHE_DESKTOP_CLAUDE_DEFAULT_MACOS_KEYCHAIN_FINGERPRINT =
  "codevalanche.claude-code.default-macos-keychain.v1"

type CodevalancheDesktopClaudeCliVerificationRecord = {
  readonly version: 2 | 3
  readonly authorityEpoch: string | null
  readonly credentialPath: string
  readonly credentialFingerprint: string
  readonly state: Exclude<CodevalancheDesktopClaudeCliVerificationState, "missing">
  readonly checkedAt: string
  /**
   * Official `auth status --json` subscriptionType, when a successful probe
   * supplied one. This is display/usage metadata, never credential material.
   */
  readonly planRef: string | null
  /**
   * Q53: set only on an `invalid` verdict that a RUN observed — the official
   * CLI itself refused this exact credential mid-turn ("Failed to authenticate:
   * OAuth session expired and could not be refreshed"). `claude auth status`
   * reads the saved login and still says `loggedIn: true` for such a session,
   * so the probe may not overwrite this verdict for the same credential; a new
   * sign-in writes a new credential file, which ends it.
   */
  readonly refusedByRun?: true
}
const CODEVALANCHE_DESKTOP_CLAUDE_VERIFICATION_MAX_AGE_MS = 12 * 60 * 60 * 1000
// Used only when the marker cannot be persisted. A successfully persisted
// record is always re-read from disk so another Desktop process can revoke it.
const volatileRecords = new Map<string, CodevalancheDesktopClaudeCliVerificationRecord>()

export function readCodevalancheDesktopClaudeCliVerification(input: {
  readonly credentialsPath: string
  readonly credentialFingerprint?: string | null
  readonly env?: Record<string, string | undefined>
  readonly now?: () => number
}): CodevalancheDesktopClaudeCliVerificationState {
  return resolveCurrentCodevalancheDesktopClaudeCliVerification(input).state
}

/**
 * N33 (F1): the verdict, its plan and WHETHER IT IS AN ANSWER, from one read of
 * the marker. `recorded` is true only when a current record names this exact
 * credential; an `unverified` with no such record means "not checked since the
 * credential last changed" (Claude Code rewrites the file on every token
 * refresh), which is not a statement about the session.
 */
export function readCodevalancheDesktopClaudeCliVerificationVerdict(input: {
  readonly credentialsPath: string
  readonly credentialFingerprint?: string | null
  readonly env?: Record<string, string | undefined>
  readonly now?: () => number
}): {
  readonly state: CodevalancheDesktopClaudeCliVerificationState
  readonly planRef: string | null
  readonly recorded: boolean
  readonly refusedByRun: boolean
} {
  const current = resolveCurrentCodevalancheDesktopClaudeCliVerification(input)
  return {
    state: current.state,
    planRef: current.state === "verified" ? current.record?.planRef ?? null : null,
    recorded: current.record !== null,
    refusedByRun: current.state === "invalid" && current.record?.refusedByRun === true,
  }
}

function resolveCurrentCodevalancheDesktopClaudeCliVerification(input: {
  readonly credentialsPath: string
  readonly credentialFingerprint?: string | null
  readonly env?: Record<string, string | undefined>
  readonly now?: () => number
}): {
  readonly state: CodevalancheDesktopClaudeCliVerificationState
  readonly record: CodevalancheDesktopClaudeCliVerificationRecord | null
} {
  const fingerprint = input.credentialFingerprint
    ?? readCodevalancheDesktopClaudeCliCredentialFingerprint(input.credentialsPath)
  if (!fingerprint) return { state: "missing", record: null }
  const markerPath = resolveCodevalancheDesktopClaudeCliVerificationPath(input.env)
  const diskRecord = readVerificationRecord(markerPath)
  const volatileRecord = volatileRecords.get(markerPath) ?? null
  const record = diskRecord.kind === "valid"
    ? selectNewestVerificationRecord(diskRecord.record, volatileRecord)
    : diskRecord.kind === "missing"
      ? volatileRecord
      : null
  if (!record) return { state: "unverified", record: null }
  if (record.credentialPath !== path.resolve(input.credentialsPath)) return { state: "unverified", record: null }
  if (record.credentialFingerprint !== fingerprint) return { state: "unverified", record: null }
  const checkedAt = Date.parse(record.checkedAt)
  const now = input.now?.() ?? Date.now()
  const ageMs = now - checkedAt
  if (
    !Number.isFinite(checkedAt)
    || ageMs < 0
    || ageMs > CODEVALANCHE_DESKTOP_CLAUDE_VERIFICATION_MAX_AGE_MS
  ) {
    return { state: "unverified", record: null }
  }
  return { state: record.state, record }
}

/**
 * Q53 (0.2.7811, 25 Sep 2026): a subscription run that the official Claude CLI
 * refused for its credential writes that verdict where every surface reads the
 * sign-in state from — Settings ▸ AI Providers (the card and Installed CLIs),
 * Setup Guide and the next run's own pre-flight. Before this, a run died on
 * "OAuth session expired" while AI Providers kept saying "Connected" / "Ready".
 *
 * Bound to the credential the run STARTED with: if the file changed under the
 * run (a refresh that did land), nothing is written. Total: never throws.
 */
export function recordCodevalancheDesktopClaudeCliRunRefusal(input: {
  readonly credentialsPath: string
  readonly credentialFingerprint: string | null
  readonly env?: Record<string, string | undefined>
  readonly now?: () => Date
}): boolean {
  if (!input.credentialFingerprint) return false
  try {
    return recordCodevalancheDesktopClaudeCliVerification({
      credentialsPath: input.credentialsPath,
      expectedCredentialFingerprint: input.credentialFingerprint,
      env: input.env,
      state: "invalid",
      refusedByRun: true,
      ...(input.now ? { now: input.now } : {}),
    })
  } catch {
    return false
  }
}

function recordCodevalancheDesktopClaudeCliVerification(input: {
  readonly credentialsPath: string
  readonly expectedAuthorityEpoch?: string | null
  readonly expectedCredentialFingerprint?: string | null
  readonly state: Exclude<CodevalancheDesktopClaudeCliVerificationState, "missing">
  /** Q53: only `recordCodevalancheDesktopClaudeCliRunRefusal` sets this. */
  readonly refusedByRun?: boolean
  /** Only the official auth-status probe may name this value. */
  readonly planRef?: string | null
  readonly env?: Record<string, string | undefined>
  readonly now?: () => Date
}): boolean {
  const fileFingerprint = readCodevalancheDesktopClaudeCliCredentialFingerprint(input.credentialsPath)
  const fingerprint = fileFingerprint ?? (
    process.platform === "darwin"
    && input.expectedCredentialFingerprint === CODEVALANCHE_DESKTOP_CLAUDE_DEFAULT_MACOS_KEYCHAIN_FINGERPRINT
      ? CODEVALANCHE_DESKTOP_CLAUDE_DEFAULT_MACOS_KEYCHAIN_FINGERPRINT
      : null
  )
  if (!fingerprint) return false
  if (
    input.expectedCredentialFingerprint !== undefined
    && input.expectedCredentialFingerprint !== fingerprint
  ) {
    return false
  }
  const markerPath = resolveCodevalancheDesktopClaudeCliVerificationPath(input.env)
  const planRef = input.planRef === undefined
    ? readCurrentClaudeCliVerificationPlanRef({
      authorityEpoch: null,
      credentialsPath: input.credentialsPath,
      credentialFingerprint: fingerprint,
      markerPath,
    })
    : normalizeClaudeCliVerificationPlanRef(input.planRef)
  const record: CodevalancheDesktopClaudeCliVerificationRecord = {
    version: 3,
    authorityEpoch: null,
    credentialPath: path.resolve(input.credentialsPath),
    credentialFingerprint: fingerprint,
    state: input.state,
    checkedAt: (input.now?.() ?? new Date()).toISOString(),
    planRef,
    ...(input.state === "invalid" && input.refusedByRun === true ? { refusedByRun: true as const } : {}),
  }
  try {
    mkdirSync(path.dirname(markerPath), { recursive: true })
    const temporaryPath = `${markerPath}.${process.pid}.tmp`
    try {
      writeFileSync(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
      renameSync(temporaryPath, markerPath)
    } finally {
      rmSync(temporaryPath, { force: true })
    }
    volatileRecords.delete(markerPath)
  } catch {
    // The volatile record still keeps this Desktop process honest when the
    // optional persistence directory is unavailable.
    volatileRecords.set(markerPath, record)
  }
  return true
}

export function resolveCodevalancheDesktopClaudeCliVerificationAuthorityEpoch(
  _env: Record<string, string | undefined> = getEnvironment(),
): null {
  return null
}

function resolveCodevalancheDesktopClaudeCliVerificationPath(
  env: Record<string, string | undefined> = getEnvironment(),
): string {
  const override = env.CODEVALANCHE_DESKTOP_CLAUDE_VERIFICATION_PATH?.trim()
  // A record is only meaningful for the authority epoch that produced it, and every Desktop
  // instance owns a different authority record. One machine-global marker therefore held one
  // instance's epoch at a time: the last instance to verify silently pushed every other instance
  // back to "unverified", and their next run died pre-flight as if the user were signed out. The
  // marker lives next to the authority record it is bound to, so instances stop overwriting each
  // other while an instance's own processes (main and sidecar share the user-data path) still see
  // one record and can still revoke it. Runtimes that declare no authority keep the shared path.
  const authorityPath = env.CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH?.trim()
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir()
  const markerPath = override
    ? path.resolve(override)
    : authorityPath
      ? path.join(path.dirname(path.resolve(authorityPath)), "claude-auth-verification.json")
      : path.join(/*turbopackIgnore: true*/ home, ".creator", "claude-auth-verification.json")
  // Additional accounts share the desktop authority, but each owns a distinct
  // credential and verification record. Refreshing B must not revoke A by
  // replacing the one record the primary account also reads.
  const userData = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  const configDir = env.CLAUDE_CONFIG_DIR?.trim()
  if (userData && configDir && path.isAbsolute(userData) && path.isAbsolute(configDir)) {
    const profileId = path.relative(path.join(userData, "claude-account-profiles"), path.resolve(configDir))
    if (/^acct_[0-9a-f]{8}$/u.test(profileId)) {
      const marker = path.parse(markerPath)
      return path.join(/*turbopackIgnore: true*/ marker.dir, `${marker.name}.${profileId}${marker.ext}`)
    }
  }
  return markerPath
}

export function readCodevalancheDesktopClaudeCliCredentialFingerprint(credentialsPath: string): string | null {
  try {
    const stat = statSync(credentialsPath, { bigint: true })
    if (!stat.isFile() || stat.size <= BigInt(0)) return null
    // Codevalanche never reads credential bytes. Device/inode, birth, modification
    // and change times make normal replacement/rotation observable while the
    // official Claude CLI remains the only credential-content reader.
    return [
      stat.dev,
      stat.ino,
      stat.size,
      stat.birthtimeNs,
      stat.mtimeNs,
      stat.ctimeNs,
    ].join(":")
  } catch {
    return null
  }
}

/**
 * The Claude credential fingerprint that surfaces are allowed to see.
 *
 * The raw value above is a filesystem identity tuple. It is exactly right for
 * the verification marker, which never leaves this module's own file - but it
 * is machine-local metadata (device, inode, birth time) and it is legible, so
 * it is not a value to stamp onto rows a UI reads back. This is the published
 * form: a domain-separated digest that answers only "same account or not".
 *
 * Returns null when there is no credential to fingerprint. Null is NOT the
 * same as "matches": every consumer treats an unnamed credential as unproven
 * rather than as agreement.
 *
 * TOTAL BY CONSTRUCTION. Its hottest caller stamps usage rows from inside a
 * live CLI turn, and usage must never block a run - so every failure mode,
 * including a host that cannot even name a home directory, degrades to "no
 * fingerprint" instead of throwing into the stream collector.
 */
export function readCodevalancheDesktopClaudeCliUsageCredentialFingerprint(
  credentialsPath: string,
): string | null {
  try {
    return fingerprintCodevalancheDesktopUsageCredential(
      readCodevalancheDesktopClaudeCliCredentialFingerprint(credentialsPath),
    )
  } catch {
    return null
  }
}

type CodevalancheDesktopClaudeCliVerificationRecordRead =
  | { readonly kind: "missing" }
  | { readonly kind: "invalid" }
  | { readonly kind: "valid"; readonly record: CodevalancheDesktopClaudeCliVerificationRecord }

function normalizeClaudeCliVerificationPlanRef(value: unknown): string | null {
  if (typeof value !== "string") return null
  const normalized = value.trim()
  return normalized.length > 0 && normalized.length <= 128 ? normalized : null
}

/**
 * An execution may renew a verified marker without rerunning `auth status`.
 * Keep a current plan published by the official status probe for that exact
 * credential, but never recover one from an old, invalid, or foreign marker.
 */
function readCurrentClaudeCliVerificationPlanRef(input: {
  readonly authorityEpoch: string | null
  readonly credentialsPath: string
  readonly credentialFingerprint: string
  readonly markerPath: string
}): string | null {
  const diskRecord = readVerificationRecord(input.markerPath)
  const volatileRecord = volatileRecords.get(input.markerPath) ?? null
  const record = diskRecord.kind === "valid"
    ? selectNewestVerificationRecord(diskRecord.record, volatileRecord)
    : diskRecord.kind === "missing"
      ? volatileRecord
      : null
  if (!record || record.state !== "verified") return null
  if (record.credentialPath !== path.resolve(input.credentialsPath)) return null
  if (record.credentialFingerprint !== input.credentialFingerprint) return null
  const checkedAt = Date.parse(record.checkedAt)
  const ageMs = Date.now() - checkedAt
  if (!Number.isFinite(checkedAt) || ageMs < 0 || ageMs > CODEVALANCHE_DESKTOP_CLAUDE_VERIFICATION_MAX_AGE_MS) {
    return null
  }
  return record.planRef
}

function selectNewestVerificationRecord(
  diskRecord: CodevalancheDesktopClaudeCliVerificationRecord,
  volatileRecord: CodevalancheDesktopClaudeCliVerificationRecord | null,
): CodevalancheDesktopClaudeCliVerificationRecord {
  if (!volatileRecord) return diskRecord
  const diskTime = Date.parse(diskRecord.checkedAt)
  const volatileTime = Date.parse(volatileRecord.checkedAt)
  if (!Number.isFinite(volatileTime)) return diskRecord
  if (!Number.isFinite(diskTime) || volatileTime > diskTime) return volatileRecord
  if (
    volatileTime === diskTime
    && verificationStatePriority(volatileRecord.state) > verificationStatePriority(diskRecord.state)
  ) {
    return volatileRecord
  }
  return diskRecord
}

function verificationStatePriority(
  state: CodevalancheDesktopClaudeCliVerificationRecord["state"],
): number {
  if (state === "invalid") return 2
  if (state === "unverified") return 1
  return 0
}

function readVerificationRecord(markerPath: string): CodevalancheDesktopClaudeCliVerificationRecordRead {
  try {
    const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as Partial<CodevalancheDesktopClaudeCliVerificationRecord>
    if (
      (parsed.version !== 2 && parsed.version !== 3)
      || (parsed.authorityEpoch !== null && typeof parsed.authorityEpoch !== "string")
      || typeof parsed.credentialPath !== "string"
      || typeof parsed.credentialFingerprint !== "string"
      || typeof parsed.checkedAt !== "string"
      || (parsed.state !== "verified" && parsed.state !== "invalid" && parsed.state !== "unverified")
    ) {
      return { kind: "invalid" }
    }
    const planRef = parsed.version === 3
      ? normalizeClaudeCliVerificationPlanRef(parsed.planRef)
      : null
    if (parsed.version === 3 && parsed.planRef !== null && planRef === null) {
      return { kind: "invalid" }
    }
    return {
      kind: "valid",
      record: {
        version: parsed.version,
        authorityEpoch: parsed.authorityEpoch,
        credentialPath: parsed.credentialPath,
        credentialFingerprint: parsed.credentialFingerprint,
        state: parsed.state,
        checkedAt: parsed.checkedAt,
        planRef,
        ...(parsed.state === "invalid" && parsed.refusedByRun === true ? { refusedByRun: true as const } : {}),
      },
    }
  } catch {
    try {
      statSync(markerPath)
      return { kind: "invalid" }
    } catch {
      return { kind: "missing" }
    }
  }
}
