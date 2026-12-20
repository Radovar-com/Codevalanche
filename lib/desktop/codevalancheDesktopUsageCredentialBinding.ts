/**
 * codevalancheDesktopUsageCredentialBinding.ts
 *
 * The READ half of the account-switch door.
 *
 * The store already refuses to MERGE one credential's limit status onto
 * another's, and it already exports a binder that drops rows belonging to a
 * credential that is no longer in force - but nothing called that binder, so
 * the only door actually standing was the write-time one. That leaves a real
 * hole: rows written before the binding existed, rows written by a build that
 * did not stamp, and any row that survives a switch the writer never observed
 * (the user signs out and never runs a turn again) are all still on disk, and
 * the surfaces read them straight out.
 *
 * This module resolves the fingerprints CURRENTLY in force and hands them to
 * the store's binder, so a row that can be PROVEN to describe another account
 * is dropped rather than displayed.
 *
 * Two rules, both of them the program's law that a claim the product cannot
 * substantiate is not displayed as fact:
 *
 *   - A provider whose in-force fingerprint cannot be established is left
 *     UNSPECIFIED, not stamped with a guess. The binder treats an unknown
 *     expectation as no evidence and passes the row through, because deleting
 *     a real reading on a fabricated mismatch is the same class of lie in the
 *     other direction.
 *
 *   - Resolution never throws and never blocks. Usage is telemetry; a failure
 *     to read a credential file degrades to "cannot prove a mismatch", which
 *     is the pre-existing behaviour, never to an error the caller must handle.
 */

import {
  readCodevalancheDesktopUsageSnapshot,
  fingerprintCodevalancheDesktopUsageCredential,
  buildCodevalancheDesktopUsageConnectionKey,
  type CodevalancheDesktopUsageSnapshot,
} from "./codevalancheDesktopUsageStore.ts"
import {
  CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
  resolveCodevalancheDesktopClaudeCredentialsPath,
} from "../../compat/motor-node/retained-claude/lib/desktop/codevalancheDesktopClaudeCliAuth.ts"
import { readCodevalancheDesktopClaudeCliUsageCredentialFingerprint } from "../../compat/motor-node/retained-claude/lib/desktop/codevalancheDesktopClaudeCliAuthVerification.ts"
import { resolveCodevalancheDesktopCodexHome } from "./codevalancheDesktopCodexHome.ts"
import { readCodevalancheDesktopCodexCliRunCredentialFingerprint } from "./codevalancheDesktopCodexCliRunRefusal.ts"
import { listCodevalancheDesktopCodexAccountProfiles } from "./codevalancheDesktopCodexAccountProfiles.ts"
import { inspectCodevalancheDesktopCodexCliSourceAuth } from "./codevalancheDesktopCodexCliSourceAuth.ts"
import { deriveCodevalancheProviderInstance } from "../ai/codevalancheProviderConnectionDerivation.ts"

/**
 * The credential fingerprint in force for every provider this process can
 * name, keyed by the provider id the usage store files rows under.
 *
 * Codex's zero-turn quota writer uses the file-identity digest from the exact
 * home it probes, wrapped in the usage store's domain. The read side derives
 * that same value without reading credential bytes.
 */
export function resolveCodevalancheDesktopUsageCredentialFingerprints(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | null> {
  const fingerprints: Record<string, string | null> = {}
  try {
    fingerprints[CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID] =
      readCodevalancheDesktopClaudeCliUsageCredentialFingerprint(
        resolveCodevalancheDesktopClaudeCredentialsPath(env),
      )
  } catch {
    // No credential to name. The binder reads that as "unproven", not "differs".
  }
  try {
    const defaultHome = resolveCodevalancheDesktopCodexHome(env)
    fingerprints.codex = fingerprintCodevalancheDesktopUsageCredential(
      readCodevalancheDesktopCodexCliRunCredentialFingerprint(defaultHome),
    )
    const defaultAuth = inspectCodevalancheDesktopCodexCliSourceAuth({ ...env, CODEX_HOME: defaultHome }, process.platform)
    if ((defaultAuth.state === "present" || (defaultAuth.state === "reconnect_required" && defaultAuth.renewable)) && fingerprints.codex) {
      const connectionId = deriveCodevalancheProviderInstance({
        driverId: "codex", binding: { kind: "account", accountRef: defaultAuth.accountRef },
      }).providerInstanceId as string
      fingerprints[buildCodevalancheDesktopUsageConnectionKey("codex", connectionId)] = fingerprints.codex
    }
    for (const profile of listCodevalancheDesktopCodexAccountProfiles(env)) {
      if (!profile.connectionId) continue
      const rowKey = buildCodevalancheDesktopUsageConnectionKey("codex", profile.connectionId)
      if (Object.hasOwn(fingerprints, rowKey)) continue
      fingerprints[rowKey] =
        fingerprintCodevalancheDesktopUsageCredential(
          readCodevalancheDesktopCodexCliRunCredentialFingerprint(profile.home),
        )
    }
  } catch {
    // A home whose identity is unreadable cannot prove a mismatch.
  }
  return fingerprints
}

/**
 * The single door every usage surface reads through.
 *
 * Callers must not reach for `readCodevalancheDesktopUsageSnapshot` directly: that
 * one returns whatever is on disk, including another account's rows.
 */
export function readCodevalancheDesktopUsageSnapshotForCurrentCredentials(
  env: Record<string, string | undefined> = process.env,
): CodevalancheDesktopUsageSnapshot {
  const expected = resolveCodevalancheDesktopUsageCredentialFingerprints(env)
  const snapshot = readCodevalancheDesktopUsageSnapshot(env, {
    credentialFingerprints: expected,
  })
  // The generic binder keeps unstamped legacy rows when it cannot prove a
  // mismatch. Codex quota has an exact current auth-file generation available:
  // an unstamped row or a removed profile cannot truthfully name that account.
  for (const [rowKey, row] of Object.entries(snapshot)) {
    if (rowKey !== "codex" && !rowKey.startsWith("codex@")) continue
    if (!expected[rowKey]
      || row.credentialFingerprint !== expected[rowKey]
      || (rowKey === "codex" && row.connectionId !== null)
      || (rowKey.startsWith("codex@") && row.connectionId !== rowKey.slice("codex@".length))) {
      delete snapshot[rowKey]
    }
  }
  return snapshot
}
