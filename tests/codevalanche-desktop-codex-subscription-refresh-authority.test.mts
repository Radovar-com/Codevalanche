import "./_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import {
  refreshCodevalancheDesktopCodexCliSubscriptionAuth,
  resetCodevalancheDesktopCodexCliSubscriptionRefreshForTests,
} from "../lib/desktop/codevalancheDesktopCodexCliSubscriptionRefresh.ts"

/**
 * MANDAT-CODEVALANCHE-20260913 section 13.4, Codex half, lot D14.
 *
 * The divergence (13.2): `codevalancheDesktopCodexCliSanitizedAuth.ts:83-87`
 * turns an expired — or absent — access-token `exp` into `reconnect_required`,
 * and `codexCliExternalAgentProvider.ts:485` refuses the run on it, BEFORE the
 * native app-server has had any opportunity to refresh the account it owns. The right
 * source is the native component's `account/read`, and ITS verdict.
 *
 * What replaces the expiry-only verdict is the native owner's answer for the
 * SELECTED profile — not a Codevalanche-side OAuth client. What does not change:
 * the selected-home binding, the exact-account gate, and the refusal to start
 * on a credential nobody could renew.
 */

function jwt(label: string, accountId: string, expiresAtMs: number) {
  const header = Buffer.from(JSON.stringify({ alg: "test" })).toString("base64url")
  const claims = Buffer.from(JSON.stringify({
    exp: Math.floor(expiresAtMs / 1000),
    sub: `subject-${label}`,
    "https://api.openai.com/auth": {
      chatgpt_account_id: accountId,
      chatgpt_plan_type: "plus",
      chatgpt_user_id: `user-${label}`,
    },
  })).toString("base64url")
  return `${header}.${claims}.${Buffer.from(`sig-${label}`).toString("base64url")}`
}

type AuthShape = {
  readonly accountId: string
  readonly expiresAtMs: number
  readonly refreshToken?: string | null
  readonly omitRefreshToken?: boolean
}

function authDocument(input: AuthShape): string {
  const tokens: Record<string, unknown> = {
    id_token: jwt("native", input.accountId, Date.now() + 7_200_000),
    access_token: jwt("native", input.accountId, input.expiresAtMs),
    account_id: input.accountId,
  }
  if (!input.omitRefreshToken) tokens.refresh_token = input.refreshToken ?? "native-refresh-token"
  return JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens,
    last_refresh: new Date().toISOString(),
  })
}

function nativeHome(input: AuthShape): string {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "codevalanche-codex-refresh-")))
  const authFile = path.join(home, "auth.json")
  writeFileSync(authFile, authDocument(input))
  chmodSync(authFile, 0o600)
  return home
}

const EXPIRED_MS = Date.now() - 60_000
const VALID_MS = Date.now() + 7_200_000

test("two runs racing on one profile share a single native renewal and the same answer", async () => {
  resetCodevalancheDesktopCodexCliSubscriptionRefreshForTests()
  const codexHome = nativeHome({ accountId: "acct_alpha", expiresAtMs: EXPIRED_MS })
  let asked = 0
  let release: (() => void) | null = null
  const held = new Promise<void>((resolve) => { release = resolve })

  const refreshNativeAccount = async ({ codexHome: home }: { codexHome: string }) => {
    asked += 1
    await held
    writeFileSync(path.join(home, "auth.json"), authDocument({ accountId: "acct_alpha", expiresAtMs: VALID_MS }))
    return { authenticated: true, accountId: "acct_alpha", code: null }
  }

  const first = refreshCodevalancheDesktopCodexCliSubscriptionAuth({ codexHome, refreshNativeAccount })
  // The second caller arrives while the first renewal is still in flight.
  await new Promise((resolve) => setTimeout(resolve, 0))
  const second = refreshCodevalancheDesktopCodexCliSubscriptionAuth({ codexHome, refreshNativeAccount })
  await new Promise((resolve) => setTimeout(resolve, 0))
  release?.()

  const [firstOutcome, secondOutcome] = await Promise.all([first, second])
  assert.equal(
    asked,
    1,
    "two concurrent callers each ran their own OAuth renewal; that is how a valid refresh token gets spent twice",
  )
  assert.equal(firstOutcome.ok, true)
  assert.equal(secondOutcome.ok, true)
  assert.equal(firstOutcome.accountId, "acct_alpha")
  assert.equal(secondOutcome.accountId, "acct_alpha", "the two callers were given different answers")
  assert.equal(firstOutcome.attemptedNativeRefresh, true)
  assert.equal(secondOutcome.attemptedNativeRefresh, true)

  // The flight is released once it settles: a later renewal asks again.
  const third = await refreshCodevalancheDesktopCodexCliSubscriptionAuth({ codexHome, refreshNativeAccount })
  assert.equal(third.ok, true)
  assert.equal(third.attemptedNativeRefresh, false, "a credential that is now current was renewed again")
  assert.equal(asked, 1)
})

test("Codevalanche's own disabled refresh sentinel is never sent to a token endpoint", async () => {
  resetCodevalancheDesktopCodexCliSubscriptionRefreshForTests()
  // This is what an isolated per-run home holds: a non-network placeholder.
  const codexHome = nativeHome({
    accountId: "acct_alpha",
    expiresAtMs: EXPIRED_MS,
    refreshToken: "codevalanche-disabled-refresh-11111111-2222-4333-8444-555555555555",
  })
  let asked = 0
  const outcome = await refreshCodevalancheDesktopCodexCliSubscriptionAuth({
    codexHome,
    refreshNativeAccount: async () => {
      asked += 1
      return { authenticated: false, accountId: null, code: null }
    },
  })
  assert.equal(asked, 0, "a placeholder refresh credential was carried to the native owner")
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, "codex_cli_reconnect_required")
  assert.equal(outcome.attemptedNativeRefresh, false)
})
