import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_SESSION_REAUTH_RETRY_MS,
  getCodevalancheSessionSnapshot,
  refreshCodevalancheSession,
  resetCodevalancheSessionStoreForTesting,
  subscribeToCodevalancheSession,
} from "../../lib/codevalanche/session/codevalancheSessionStore.ts"

const session = {
  tenantId: "account-tenant",
  userId: "account-user",
  email: "member@example.test",
}

test("malformed successful session answers preserve the last identity without authorizing it", async (t) => {
  t.after(resetCodevalancheSessionStoreForTesting)
  let answer: unknown = session
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, session: answer }))
  for (const malformed of [[], {}, { userId: "account-user" }, { tenantId: "account-tenant" },
    { ...session, tenantId: " " }, { ...session, userId: 7 }]) {
    resetCodevalancheSessionStoreForTesting()
    answer = session
    await refreshCodevalancheSession()
    const generation = getCodevalancheSessionSnapshot().sessionGeneration
    answer = malformed
    await refreshCodevalancheSession()
    const snapshot = getCodevalancheSessionSnapshot()
    assert.equal(snapshot.authorized, false, JSON.stringify(malformed))
    assert.equal(snapshot.errorKind, "invalid-response")
    assert.deepEqual(snapshot.session, session)
    assert.equal(snapshot.sessionGeneration, generation)
  }
})

test("a successful refresh cancels the pending refusal retry", async (t) => {
  t.after(resetCodevalancheSessionStoreForTesting)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let refused = false
  t.mock.method(globalThis, "fetch", async () => refused
    ? Response.json({ ok: false, reasons: ["central-account-session-revoked"] }, { status: 401 })
    : Response.json({ ok: true, session }))
  await refreshCodevalancheSession()
  refused = true
  await refreshCodevalancheSession()
  assert.equal(getCodevalancheSessionSnapshot().status, "revalidating")
  refused = false
  await refreshCodevalancheSession()
  assert.equal(getCodevalancheSessionSnapshot().status, "authenticated")
  refused = true
  t.mock.timers.tick(CODEVALANCHE_SESSION_REAUTH_RETRY_MS)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(getCodevalancheSessionSnapshot().status, "authenticated")
  assert.equal(getCodevalancheSessionSnapshot().authorized, true)
})

test("a pending refusal retry cannot replace a newer recovery read", async (t) => {
  t.after(resetCodevalancheSessionStoreForTesting)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let answer: "valid" | "refused" | "recovering" = "valid"
  let finishRecovery!: (response: Response) => void
  t.mock.method(globalThis, "fetch", async () => {
    if (answer === "recovering") {
      answer = "refused"
      return new Promise<Response>((resolve) => { finishRecovery = resolve })
    }
    return answer === "valid"
      ? Response.json({ ok: true, session })
      : Response.json({ ok: false, reasons: ["central-account-session-revoked"] }, { status: 401 })
  })
  await refreshCodevalancheSession()
  answer = "refused"
  await refreshCodevalancheSession()
  answer = "recovering"
  const recovery = refreshCodevalancheSession()
  t.mock.timers.tick(CODEVALANCHE_SESSION_REAUTH_RETRY_MS)
  await new Promise<void>((resolve) => setImmediate(resolve))
  finishRecovery(Response.json({ ok: true, session }))
  await recovery
  assert.equal(getCodevalancheSessionSnapshot().status, "authenticated")
  assert.equal(getCodevalancheSessionSnapshot().authorized, true)
})

test("failed interactive sign-in preserves the existing account's refusal tolerance", async (t) => {
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
  t.after(() => {
    resetCodevalancheSessionStoreForTesting()
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor)
    else Reflect.deleteProperty(globalThis, "window")
  })
  let emit!: (frame: { phase: string; mode: string | null }) => void
  const host = Object.assign(new EventTarget(), {
    codevalancheDesktop: { accountAuth: {
      onState(callback: typeof emit) { emit = callback; return () => {} },
    } },
  })
  Object.defineProperty(globalThis, "window", { configurable: true, value: host })
  let refused = false
  t.mock.method(globalThis, "fetch", async () => refused
    ? Response.json({ ok: false, reasons: ["central-account-session-revoked"] }, { status: 401 })
    : Response.json({ ok: true, session }))
  for (const mode of ["signin", "signup", "google", "apple", "github"]) {
    resetCodevalancheSessionStoreForTesting()
    refused = false
    const unsubscribe = subscribeToCodevalancheSession(() => {})
    await new Promise<void>((resolve) => setImmediate(resolve))
    const generation = getCodevalancheSessionSnapshot().sessionGeneration
    refused = true
    emit({ phase: "error", mode })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(getCodevalancheSessionSnapshot().status, "revalidating", mode)
    assert.equal(getCodevalancheSessionSnapshot().sessionGeneration, generation, mode)
    assert.deepEqual(getCodevalancheSessionSnapshot().session, session)
    assert.equal(getCodevalancheSessionSnapshot().authorized, false)
    // The native shell uses idle/null for a real completed sign-out.
    emit({ phase: "idle", mode: null })
    assert.ok(getCodevalancheSessionSnapshot().sessionGeneration > generation)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(getCodevalancheSessionSnapshot().status, "revoked")
    assert.equal(getCodevalancheSessionSnapshot().session, null)
    unsubscribe()
  }
})
