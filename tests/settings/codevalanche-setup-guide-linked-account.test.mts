import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"

import { resolveCodevalancheOnboardingCheck } from "../../lib/desktop/onboarding/codevalancheOnboardingChecks.ts"
import { createEmptyCodevalancheOnboardingEvidence } from "../../lib/desktop/onboarding/codevalancheOnboardingEvidence.ts"
import { addCodevalancheOnboardingLinkedAccounts } from "../../lib/desktop/onboarding/codevalancheOnboardingLinkedAccounts.ts"
import { resolveCodevalancheOnboardingVerification } from "../../lib/desktop/onboarding/codevalancheOnboardingModelPath.ts"
import { createCodevalancheOnboardingProgress } from "../../lib/desktop/onboarding/codevalancheOnboardingProgress.ts"
import { readCodevalancheOnboardingProvidersEvidence } from "../../lib/desktop/onboarding/codevalancheOnboardingSources.ts"
import { REPO_ROOT, loadLocalModule } from "../components/codevalancheOnboardingCardFixture.mts"

const { probeCodevalancheOnboardingModelPath } = loadLocalModule(
  path.join(REPO_ROOT, "app/studio/_components/onboarding/codevalancheOnboardingActions.ts"),
) as unknown as typeof import("../../app/studio/_components/onboarding/codevalancheOnboardingActions.ts")

/**
 * 23 Dec 2026: Claude Code had no sign-in of its own on the computer and one
 * account linked with Settings › Your AIs › Add connection. The Setup guide
 * still said "Claude Code: not signed in".
 */
const row = (providerId: string, label: string, cliId: string) => ({
  providerId, label, runtime: { providerId, status: "not_signed_in", message: "Run `claude` in a terminal." },
  effectiveReadiness: { status: "not_signed_in", message: "" },
  cli: { cliId, label, state: "auth_required", detectedVersion: "2.1.98" },
})
const INVENTORY = { ok: true, inventory: {
  schema: "codevalanche.desktop.runtime-inventory@2", observedAt: "2026-12-23T16:00:00.000Z",
  freshness: { source: "observed", ageMs: 0, ttlMs: 60_000 },
  providers: [row("anthropic-cli", "Claude Code", "claude"), row("codex", "Codex", "codex")],
} }
const LINKED = { profileId: "acct_0123abcd", credentialPresent: true, verificationState: "verified", signedIn: true }

function host(claude: readonly Record<string, unknown>[], afterCheck = claude) {
  const calls: string[] = []
  const answer = (path: string, init?: RequestInit): unknown => {
    calls.push(`${init?.method ?? "GET"} ${path.split("/").slice(-2).join("/")}`)
    if (path.endsWith("/claude/accounts")) return { ok: true, accounts: init?.method === "POST" ? afterCheck : claude }
    if (path.endsWith("/codex/accounts")) return { ok: true, accounts: [] }
    if (path.endsWith("/claude/auth")) return { ok: true, installed: true, signedIn: false, verificationState: "missing", version: "2.1.98" }
    return null
  }
  return { calls, readJson: async (path: string, init?: RequestInit) => answer(path, init),
    fetchImpl: (async (path: string, init?: RequestInit) => Response.json(answer(path, init))) as unknown as typeof fetch }
}
async function guideRow(readJson: (path: string, init?: RequestInit) => Promise<unknown>) {
  const providers = await addCodevalancheOnboardingLinkedAccounts(readCodevalancheOnboardingProvidersEvidence(INVENTORY), readJson)
  return resolveCodevalancheOnboardingCheck("providers", { ...createEmptyCodevalancheOnboardingEvidence(), providers },
    createCodevalancheOnboardingProgress())
}

test("the Setup guide counts a Claude account linked in Codevalanche as signed in", async () => {
  const check = await guideRow(host([LINKED]).readJson)
  assert.equal(check.state, "satisfied")
  assert.match(check.evidenceLine ?? "", /Claude Code 2\.1\.98: signed in/u)
  assert.match(check.evidenceLine ?? "", /Codex 2\.1\.98: not signed in/u)
})

test("an account last checked long ago is asked again, and only its answer counts", async () => {
  const old = { ...LINKED, verificationState: "unverified", signedIn: false }
  const signedIn = host([old], [LINKED])
  assert.equal((await guideRow(signedIn.readJson)).state, "satisfied")
  assert.ok(signedIn.calls.includes("POST claude/accounts"))
  assert.equal((await guideRow(host([old], [{ ...old, verificationState: "invalid" }]).readJson)).state, "attention")
})

test("nobody linked, a link without credentials or an unreadable list signs nobody in", async () => {
  assert.equal((await guideRow(host([]).readJson)).state, "attention")
  const empty = host([{ ...LINKED, credentialPresent: false, verificationState: "missing", signedIn: false }])
  assert.equal((await guideRow(empty.readJson)).state, "attention")
  assert.equal(empty.calls.includes("POST claude/accounts"), false)
  assert.equal((await guideRow(async () => { throw new Error("offline") })).state, "attention")
})

test("the first-run check of Claude agrees with the guide", async () => {
  const verdict = async (accounts: readonly Record<string, unknown>[]) => resolveCodevalancheOnboardingVerification(
    await probeCodevalancheOnboardingModelPath({ pathId: "claude", apiKeyProviderId: "openai", fetchImpl: host(accounts).fetchImpl }))
  assert.equal((await verdict([LINKED])).state, "verified")
  assert.equal((await verdict([])).state, "failed")
})
