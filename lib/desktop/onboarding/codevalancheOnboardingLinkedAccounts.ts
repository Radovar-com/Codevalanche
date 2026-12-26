import { isRecord } from "../../isRecord.ts"
import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"
import type {
  CodevalancheOnboardingHarnessId,
  CodevalancheOnboardingProvidersEvidence,
} from "./codevalancheOnboardingEvidence.ts"

/**
 * The accounts linked inside Codevalanche ("Add connection").
 *
 * Each one lives in a profile of its own, so the runtime inventory, which looks
 * only at the CLI's own sign-in on this computer, answers "not signed in" for
 * somebody whose only account was linked here (23 Dec 2026).
 */
export const CODEVALANCHE_LINKED_ACCOUNT_ROUTES = {
  "claude-code": codevalancheRoutePath("/api/codevalanche-desktop/claude/accounts"),
  codex: codevalancheRoutePath("/api/codevalanche-desktop/codex/accounts"),
} as const satisfies Record<CodevalancheOnboardingHarnessId, string>

type ReadJson = (path: string, init?: RequestInit) => Promise<unknown>

function accountRows(body: unknown): readonly Record<string, unknown>[] {
  return isRecord(body) && Array.isArray(body.accounts) ? body.accounts.filter(isRecord) : []
}

/**
 * Whether an account linked here is signed in. Codevalanche trusts its last
 * check of a Claude account for twelve hours; an older one is asked again now,
 * and only the CLI's answer counts. A read that fails signs nobody in.
 */
export async function isCodevalancheOnboardingLinkedAccountSignedIn(
  harnessId: CodevalancheOnboardingHarnessId,
  readJson: ReadJson,
): Promise<boolean> {
  const path = CODEVALANCHE_LINKED_ACCOUNT_ROUTES[harnessId]
  try {
    const accounts = accountRows(await readJson(path))
    if (accounts.some((account) => account.signedIn === true)) return true
    for (const account of accounts) {
      if (account.credentialPresent !== true || account.verificationState !== "unverified") continue
      const checked = accountRows(await readJson(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "refresh", profileId: account.profileId }),
      }))
      if (checked.some((row) => row.profileId === account.profileId && row.signedIn === true)) return true
    }
    return false
  } catch {
    // The CLI's own sign-in, already read, stays the answer.
    return false
  }
}

/** `claude/auth` answered for the CLI itself; an account linked here stands in for a sign-in it does not have. */
export async function withCodevalancheLinkedClaudeSignIn(body: unknown, readJson: ReadJson): Promise<unknown> {
  if (!isRecord(body) || body.installed !== true || body.signedIn === true) return body
  return await isCodevalancheOnboardingLinkedAccountSignedIn("claude-code", readJson)
    ? { ...body, signedIn: true, verificationState: "verified", accountRef: null, plan: null }
    : body
}

/** The same for `codex/auth`. */
export async function withCodevalancheLinkedCodexSignIn(body: unknown, readJson: ReadJson): Promise<unknown> {
  if (!isRecord(body) || !isRecord(body.auth) || body.auth.cliAvailable === false || body.auth.authenticated === true) return body
  return await isCodevalancheOnboardingLinkedAccountSignedIn("codex", readJson)
    ? { ...body, auth: { ...body.auth, status: "connected", authenticated: true } }
    : body
}

/** The inventory's reading, with the accounts linked here counted for each installed CLI that has no sign-in of its own. */
export async function addCodevalancheOnboardingLinkedAccounts(
  evidence: CodevalancheOnboardingProvidersEvidence,
  readJson: ReadJson,
): Promise<CodevalancheOnboardingProvidersEvidence> {
  const harnesses = await Promise.all(evidence.harnesses.map(async (harness) =>
    harness.installed && !harness.signedIn
      && await isCodevalancheOnboardingLinkedAccountSignedIn(harness.harnessId, readJson)
      ? { ...harness, signedIn: true, connection: "ready" as const, message: "" }
      : harness))
  return { ...evidence, harnesses }
}
