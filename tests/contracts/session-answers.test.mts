import assert from "node:assert/strict"
import test from "node:test"

import { readGuestAdmitted, readSignedOut } from "../../lib/generated/contracts/session-display.ts"

test("a sign-out whose withdrawal was not saved is told apart from a finished one", () => {
  assert.deepEqual(readSignedOut({ ok: true, revoked: true }), { ok: true, revoked: true })
  assert.deepEqual(readSignedOut({ ok: true, revoked: false }), { ok: true, revoked: false })
  for (const raw of [{ ok: true }, { ok: true, withdrawn: true }, { ok: true, revoked: "yes" }, { ok: true, revoked: true, extra: 1 }, null]) {
    assert.equal(readSignedOut(raw), null)
  }
})

test("a guest session is started only by the exact answer", () => {
  assert.deepEqual(readGuestAdmitted({ ok: true }), { ok: true })
  for (const raw of [{}, { done: true }, { ok: 1 }, { ok: true, error: "x" }, null]) assert.equal(readGuestAdmitted(raw), null)
})
