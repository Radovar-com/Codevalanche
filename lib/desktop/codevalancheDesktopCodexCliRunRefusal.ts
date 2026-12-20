import { createHash } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import { writeFileAtomicDurableSync } from "../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"

import { resolveCodevalancheDesktopCodexThreadStorePath } from "./chat/codevalancheDesktopCodexThreadStore.ts"

/**
 * F5 (lot E, lane E4; R3 divergence table): a Codex run that the CLI refused
 * for its sign-in is written where AI Providers reads the Codex sign-in from.
 *
 * Before this, every Codex run ended "Codex isn't signed in, or its sign-in
 * expired" (Q49) while AI Providers kept saying the account was connected:
 * Settings reads Codex's state from the local `auth.json` alone, and a session
 * the server has revoked still has a well-formed `auth.json`. Claude has had
 * the same record since Q53 (`codevalancheDesktopClaudeCliAuthVerification.ts`).
 *
 * The record is bound to ONE Codex home and to the exact `auth.json` the run
 * started with. Codevalanche never reads the credential's bytes for it: the
 * file's identity (device, inode, size, birth, modification and change times)
 * is enough to see that it was replaced, which is what a new sign-in does. So:
 *
 *  - a new sign-in (a new `auth.json`) ends the record by itself;
 *  - a completed run on the same sign-in clears it (the run proved it works);
 *  - it lapses after 12 hours, like Claude's;
 *  - one account profile's home never speaks for another's.
 *
 * It lives next to the Codex thread store, so it follows the same user-data
 * locator (`CODEVALANCHE_DESKTOP_USER_DATA_DIR`). Every function is total: a
 * record that cannot be read or written is simply not there.
 */

const RUN_REFUSAL_FORMAT = "codevalanche.desktop.codex_run_refusals.v1"
const RUN_REFUSAL_FILE_NAME = "codex-run-refusals.json"
const RUN_REFUSAL_MAX_AGE_MS = 12 * 60 * 60 * 1000
const RUN_REFUSAL_MAX_ENTRIES = 32
const CREDENTIAL_FINGERPRINT_DOMAIN = "codevalanche.desktop.codex_run_refusal/credential/v1"

type CodevalancheDesktopCodexCliRunRefusalEntry = {
  readonly credentialFingerprint: string
  readonly refusedAt: string
}

type CodevalancheDesktopCodexCliRunRefusalEnv = Readonly<Record<string, string | undefined>>

/**
 * The sign-in a run starts with, as a digest of the `auth.json` file's
 * identity in that home — never its contents. Null when there is no file.
 */
export function readCodevalancheDesktopCodexCliRunCredentialFingerprint(codexHome: string): string | null {
  try {
    const stat = statSync(path.join(codexHome, "auth.json"), { bigint: true })
    if (!stat.isFile() || stat.size <= BigInt(0)) return null
    return createHash("sha256")
      .update([
        CREDENTIAL_FINGERPRINT_DOMAIN,
        codexHomeKey(codexHome),
        stat.dev,
        stat.ino,
        stat.size,
        stat.birthtimeNs,
        stat.mtimeNs,
        stat.ctimeNs,
      ].join("\0"))
      .digest("hex")
  } catch {
    return null
  }
}

/**
 * Records that the Codex CLI refused the sign-in of `codexHome` during a run.
 * Written only when the file is still the one the run started with: a sign-in
 * that changed under the run (a refresh that did land, a new sign-in) is not
 * the one that was refused.
 */
export function recordCodevalancheDesktopCodexCliRunRefusal(input: {
  readonly codexHome: string
  /** `readCodevalancheDesktopCodexCliRunCredentialFingerprint` when the run started. */
  readonly credentialFingerprint: string | null
  readonly env?: CodevalancheDesktopCodexCliRunRefusalEnv
  readonly now?: () => Date
}): boolean {
  try {
    if (!input.credentialFingerprint) return false
    if (readCodevalancheDesktopCodexCliRunCredentialFingerprint(input.codexHome) !== input.credentialFingerprint) return false
    const storePath = resolveCodevalancheDesktopCodexCliRunRefusalPath(input.env)
    if (!storePath) return false
    const now = input.now?.() ?? new Date()
    const entries = new Map(Object.entries(readRunRefusalEntries(storePath)))
    entries.delete(codexHomeKey(input.codexHome))
    entries.set(codexHomeKey(input.codexHome), {
      credentialFingerprint: input.credentialFingerprint,
      refusedAt: now.toISOString(),
    })
    writeRunRefusalEntries(storePath, keepCurrentEntries(entries, now.getTime()))
    return true
  } catch {
    return false
  }
}

/** A completed run on this home's sign-in: an earlier refusal no longer speaks for it. */
export function clearCodevalancheDesktopCodexCliRunRefusal(input: {
  readonly codexHome: string
  readonly env?: CodevalancheDesktopCodexCliRunRefusalEnv
}): void {
  try {
    const storePath = resolveCodevalancheDesktopCodexCliRunRefusalPath(input.env)
    if (!storePath) return
    const entries = new Map(Object.entries(readRunRefusalEntries(storePath)))
    if (!entries.delete(codexHomeKey(input.codexHome))) return
    writeRunRefusalEntries(storePath, entries)
  } catch {
    // Total: a record that cannot be cleared lapses on its own.
  }
}

function resolveCodevalancheDesktopCodexCliRunRefusalPath(
  env: CodevalancheDesktopCodexCliRunRefusalEnv = process.env,
): string | null {
  const threadStorePath = resolveCodevalancheDesktopCodexThreadStorePath({ ...env })
  return threadStorePath ? path.join(path.dirname(threadStorePath), RUN_REFUSAL_FILE_NAME) : null
}

function codexHomeKey(codexHome: string): string {
  const resolved = path.resolve(codexHome)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function isCurrentEntry(entry: CodevalancheDesktopCodexCliRunRefusalEntry, nowMs: number): boolean {
  const refusedAt = Date.parse(entry.refusedAt)
  const ageMs = nowMs - refusedAt
  return Number.isFinite(refusedAt) && ageMs >= 0 && ageMs <= RUN_REFUSAL_MAX_AGE_MS
}

function keepCurrentEntries(
  entries: ReadonlyMap<string, CodevalancheDesktopCodexCliRunRefusalEntry>,
  nowMs: number,
): Map<string, CodevalancheDesktopCodexCliRunRefusalEntry> {
  const current = [...entries].filter(([, entry]) => isCurrentEntry(entry, nowMs))
  return new Map(current.slice(-RUN_REFUSAL_MAX_ENTRIES))
}

function readRunRefusalEntries(storePath: string): Readonly<Record<string, CodevalancheDesktopCodexCliRunRefusalEntry>> {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(storePath, "utf8"))
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== "object") return {}
  const document = parsed as { format?: unknown; entries?: unknown }
  if (document.format !== RUN_REFUSAL_FORMAT || !document.entries || typeof document.entries !== "object") return {}
  const entries: Record<string, CodevalancheDesktopCodexCliRunRefusalEntry> = {}
  for (const [key, value] of Object.entries(document.entries as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue
    const entry = value as { credentialFingerprint?: unknown; refusedAt?: unknown }
    if (typeof entry.credentialFingerprint !== "string" || typeof entry.refusedAt !== "string") continue
    entries[key] = { credentialFingerprint: entry.credentialFingerprint, refusedAt: entry.refusedAt }
  }
  return entries
}

function writeRunRefusalEntries(
  storePath: string,
  entries: ReadonlyMap<string, CodevalancheDesktopCodexCliRunRefusalEntry>,
): void {
  writeFileAtomicDurableSync(
    storePath,
    `${JSON.stringify({ format: RUN_REFUSAL_FORMAT, entries: Object.fromEntries(entries) }, null, 2)}\n`,
    { mode: 0o600 },
  )
}
