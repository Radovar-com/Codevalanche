import assert from "node:assert/strict"
import test from "node:test"
import {
  getCodevalancheSessionSnapshot,
  refreshCodevalancheSession,
  resetCodevalancheSessionStoreForTesting,
  subscribeToCodevalancheSession,
} from "../../lib/codevalanche/session/codevalancheSessionStore.ts"

type Frame = { phase: string; mode: string | null }

async function fixture(run: (emit: (frame: Frame) => Promise<void>) => Promise<void>) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const previousFetch = globalThis.fetch
  let listener: ((frame: Frame) => void) | undefined
  const host = Object.assign(new EventTarget(), {
    codevalancheDesktop: { accountAuth: { onState(callback: (frame: Frame) => void) {
      listener = callback
      return () => { listener = undefined }
    } } },
  })
  Object.defineProperty(globalThis, "window", { configurable: true, value: host })
  resetCodevalancheSessionStoreForTesting()
  globalThis.fetch = async () => Response.json({ ok: true, session: { tenantId: "tenant-a", userId: "account-a" } })
  const unsubscribe = subscribeToCodevalancheSession(() => {})
  try {
    await refreshCodevalancheSession()
    assert.equal(getCodevalancheSessionSnapshot().authorized, true)
    globalThis.fetch = async () => Response.json({ ok: false, reasons: ["central-account-session-revoked"] }, { status: 401 })
    await run(async (frame) => {
      listener!(frame)
      // Let the real subscription's fetch, body parse and publication settle.
      await new Promise<void>((resolve) => setImmediate(resolve))
    })
  } finally {
    unsubscribe()
    resetCodevalancheSessionStoreForTesting()
    globalThis.fetch = previousFetch
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else Reflect.deleteProperty(globalThis, "window")
  }
}

test("cancelling another login preserves one-refusal tolerance without authorizing it", async () => {
  for (const mode of ["signin", "signup", "google", "apple", "github"]) {
    await fixture(async (emit) => {
      await emit({ phase: "idle", mode })
      const snapshot = getCodevalancheSessionSnapshot()
      assert.equal(snapshot.status, "revalidating", mode)
      assert.equal(snapshot.session?.userId, "account-a", mode)
      assert.equal(snapshot.authorized, false, mode)
      await refreshCodevalancheSession()
      assert.equal(getCodevalancheSessionSnapshot().status, "revoked", "two refusals remain authoritative")
    })
  }
})

test("real logout idle/null still revokes on the first refusal", async () => {
  await fixture(async (emit) => {
    const generation = getCodevalancheSessionSnapshot().sessionGeneration
    await emit({ phase: "idle", mode: null })
    const snapshot = getCodevalancheSessionSnapshot()
    assert.equal(snapshot.status, "revoked")
    assert.equal(snapshot.session, null)
    assert.equal(snapshot.authorized, false)
    assert.ok(snapshot.sessionGeneration > generation)
  })
})
