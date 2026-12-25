import test from "node:test"
import assert from "node:assert/strict"
import { describeCodevalancheAccountAuthError as describe } from "../../lib/codevalanche/session/codevalancheAccountAuthErrorMessages.ts"

test("Discovery outages use the connectivity message without recategorizing refusals", () => {
  assert.equal(describe("invalid_grant"), "studio.account.error.sessionExpired")
  assert.equal(describe("discovery_invalid"), "studio.account.error.generic")
  assert.equal(describe("discovery_issuer_mismatch"), "studio.account.error.generic")
  assert.equal(describe("discovery_unavailable"), "studio.account.error.unreachable")
})
