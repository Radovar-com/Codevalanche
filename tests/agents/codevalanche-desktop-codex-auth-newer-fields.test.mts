import assert from "node:assert/strict"
import { test } from "node:test"

import { inspectCodevalancheDesktopCodexCliManagedAuth } from "../../lib/desktop/codevalancheDesktopCodexCliSanitizedAuth.ts"

// Owner, 30 Oct 2026: on 1.1.1 Codex read "auth_file_unreadable" and vanished
// from Your AIs, the model list and the usage rings. Current Codex CLIs write
// `tokens.oauth_provenance`, `tokens.login_owner_id` and `bedrock_access_keys`,
// which an exact-key match refused.
const NOW_MS = Date.UTC(2026, 9, 30, 8)
const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
const jwt = (claims: Record<string, unknown>) => [segment({ alg: "none" }), segment(claims), "c2ln"].join(".")
const auth = { chatgpt_account_id: "acct-1", chatgpt_user_id: "user-1", chatgpt_plan_type: "pro" }
const exp = Math.floor(NOW_MS / 1000) + 3600

function document(extra: Record<string, unknown> = {}, tokenExtra: Record<string, unknown> = {}) {
  return Buffer.from(JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt({ sub: "sub-1", email: "Person@Example.com", "https://api.openai.com/auth": auth }),
      access_token: jwt({ sub: "sub-1", exp, "https://api.openai.com/auth": auth }),
      refresh_token: "refresh-1",
      account_id: "acct-1",
      ...tokenExtra,
    },
    last_refresh: new Date(NOW_MS).toISOString(),
    ...extra,
  }))
}

test("an auth.json from a current Codex CLI is a ready ChatGPT sign-in", () => {
  const inspected = inspectCodevalancheDesktopCodexCliManagedAuth(document(
    { bedrock_access_keys: null, some_future_field: { kept: true } },
    { oauth_provenance: { issuer: "https://auth.openai.com" }, login_owner_id: "login-1" },
  ), NOW_MS)
  assert.equal(inspected.state, "ready")
  assert.equal(inspected.state === "ready" ? inspected.email : null, "person@example.com")
})

test("another credential kind beside the ChatGPT tokens is still refused", () => {
  for (const extra of [{ bedrock_access_keys: { access_key_id: "x" } }, { OPENAI_API_KEY: "sk-x" }, { personal_access_token: "pat" }]) {
    assert.equal(inspectCodevalancheDesktopCodexCliManagedAuth(document(extra), NOW_MS).state, "invalid", JSON.stringify(extra))
  }
})

test("a token record missing one of the four tokens is still refused", () => {
  const bytes = JSON.parse(document().toString("utf8"))
  delete bytes.tokens.refresh_token
  assert.equal(inspectCodevalancheDesktopCodexCliManagedAuth(Buffer.from(JSON.stringify(bytes)), NOW_MS).state, "invalid")
})
