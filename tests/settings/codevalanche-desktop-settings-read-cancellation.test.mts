import assert from "node:assert/strict"
import test from "node:test"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { fetchCodevalancheDesktopSettings, saveCodevalancheDesktopSettings, resetCodevalancheDesktopSettingsRevisionForTesting } from "../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"
import { refreshCodevalancheSession, resetCodevalancheSessionStoreForTesting, announceCodevalancheSessionSignOut } from "../../lib/codevalanche/session/codevalancheSessionStore.ts"

async function rendererSession(t: test.TestContext) {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const originalFetch = globalThis.fetch
  Object.defineProperty(globalThis, "window", { value: {}, configurable: true })
  let userId = "first"
  globalThis.fetch = async () => Response.json({ ok: true, session: { tenantId: "settings-test", userId } })
  resetCodevalancheSessionStoreForTesting()
  resetCodevalancheDesktopSettingsRevisionForTesting()
  t.after(() => {
    resetCodevalancheSessionStoreForTesting()
    resetCodevalancheDesktopSettingsRevisionForTesting()
    globalThis.fetch = originalFetch
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow)
    else Reflect.deleteProperty(globalThis, "window")
  })
  await refreshCodevalancheSession()
  return { switchAccount: async () => { announceCodevalancheSessionSignOut(); userId = "second"; await refreshCodevalancheSession() } }
}

const answeredSettings = (revision: string) => ({ ok: true, status: 200,
  json: async () => ({ ok: true, settings: createDefaultCodevalancheDesktopSettings(), source: "file", writable: true, revision }) })

test("a delayed Settings write cannot publish into another account or replace its observed revision", async (t) => {
  const session = await rendererSession(t)
  let release!: (answer: ReturnType<typeof answeredSettings>) => void
  const oldWrite = saveCodevalancheDesktopSettings(createDefaultCodevalancheDesktopSettings(), async () =>
    new Promise<ReturnType<typeof answeredSettings>>((resolve) => { release = resolve }), { attempts: 1 })
  await session.switchAccount()
  await fetchCodevalancheDesktopSettings(async () => answeredSettings("second-account-revision"))
  release(answeredSettings("first-account-revision"))
  const stale = await oldWrite
  let nextRevision: string | undefined
  await saveCodevalancheDesktopSettings(createDefaultCodevalancheDesktopSettings(), async (_url, init) => {
    nextRevision = init?.headers?.["x-codevalanche-settings-revision"]
    return answeredSettings("second-account-saved")
  })
  assert.equal(stale.ok, false, "the old account's success must not enter the new account")
  assert.equal(stale.error, "settings_request_cancelled")
  assert.equal(nextRevision, "second-account-revision", "the old acknowledgement must not roll back the new account's CAS token")
})

test("a Settings write losing its reply after account switch never retries the old document", async (t) => {
  const session = await rendererSession(t)
  let reject!: (error: Error) => void
  let writes = 0
  const oldWrite = saveCodevalancheDesktopSettings(createDefaultCodevalancheDesktopSettings(), async () => {
    writes += 1
    if (writes === 1) return new Promise<ReturnType<typeof answeredSettings>>((_resolve, rejectReply) => { reject = rejectReply })
    return answeredSettings("wrong-account-write")
  })
  await session.switchAccount()
  reject(new Error("first account reply lost"))
  const stale = await oldWrite
  assert.equal(writes, 1, "retrying after the switch sends the previous account's intent under the new session")
  assert.equal(stale.ok, false)
  assert.equal(stale.error, "settings_request_cancelled")
})

test("a Guest Settings write still saves without requiring account authentication", async (t) => {
  await rendererSession(t)
  announceCodevalancheSessionSignOut()
  let writes = 0
  const saved = await saveCodevalancheDesktopSettings(createDefaultCodevalancheDesktopSettings(), async () => {
    writes += 1
    return answeredSettings("guest-saved")
  })
  assert.equal(saved.ok, true)
  assert.equal(saved.revision, "guest-saved")
  assert.equal(writes, 1)
})

test("a Guest conflict reread cannot replace the revision of an account signed in meanwhile", async (t) => {
  const session = await rendererSession(t)
  announceCodevalancheSessionSignOut()
  let entered!: () => void
  const reading = new Promise<void>((resolve) => { entered = resolve })
  let release!: (answer: ReturnType<typeof answeredSettings>) => void
  const oldWrite = saveCodevalancheDesktopSettings(createDefaultCodevalancheDesktopSettings(), async (_url, init) => {
    if (init?.method === "PUT") return {
      ok: false, status: 409,
      json: async () => ({ ok: false, error: "settings_revision_conflict", settings: createDefaultCodevalancheDesktopSettings(), source: "file", writable: true, revision: "guest-conflict" }),
    }
    entered()
    return new Promise<ReturnType<typeof answeredSettings>>((resolve) => { release = resolve })
  })
  await reading
  await session.switchAccount()
  await fetchCodevalancheDesktopSettings(async () => answeredSettings("second-account-current"))
  release(answeredSettings("guest-late-revision"))
  assert.equal((await oldWrite).error, "settings_request_cancelled")
  let revision: string | undefined
  await saveCodevalancheDesktopSettings(createDefaultCodevalancheDesktopSettings(), async (_url, init) => {
    revision = init?.headers?.["x-codevalanche-settings-revision"]
    return answeredSettings("second-account-saved")
  })
  assert.equal(revision, "second-account-current", "Guest's delayed conflict read must not overwrite the signed-in account's CAS token")
})

test("eight simultaneous unowned renderer Settings reads share one request within the confirmed session", async (t) => {
  await rendererSession(t)
  let requests = 0
  let release!: (answer: ReturnType<typeof answeredSettings>) => void
  const response = new Promise<ReturnType<typeof answeredSettings>>((resolve) => { release = resolve })
  const transport = async () => { requests += 1; return response }
  const reads = Array.from({ length: 8 }, () => fetchCodevalancheDesktopSettings(transport))
  // Settle every old-path request as well so a red test does not retain timers.
  // The shared fixture promise represents one eventual HTTP answer.
  release(answeredSettings("shared"))
  const results = await Promise.all(reads)
  assert.equal(requests, 1)
  assert.ok(results.every((result) => result.ok && result.revision === "shared"))
  assert.notEqual(results[0]!.settings, results[1]!.settings, "consumer drafts must not mutate one another")
})

test("an account transition cannot join or publish the previous account's pending Settings answer", async (t) => {
  const session = await rendererSession(t)
  const pending: Array<(answer: ReturnType<typeof answeredSettings>) => void> = []
  const transport = async () => new Promise<ReturnType<typeof answeredSettings>>((resolve) => pending.push(resolve))
  const old = fetchCodevalancheDesktopSettings(transport)
  await session.switchAccount()
  const fresh = fetchCodevalancheDesktopSettings(transport)
  assert.equal(pending.length, 2)
  pending[1]!(answeredSettings("new-account"))
  assert.equal((await fresh).revision, "new-account")
  pending[0]!(answeredSettings("old-account"))
  const stale = await old
  assert.equal(stale.ok, false)
  assert.equal(stale.revision, null)
})

test("a Settings write separates new reads and cannot have its CAS revision rolled back by the old shared read", async (t) => {
  await rendererSession(t)
  let release!: (answer: ReturnType<typeof answeredSettings>) => void
  const oldTransport = async () => new Promise<ReturnType<typeof answeredSettings>>((resolve) => { release = resolve })
  const old = fetchCodevalancheDesktopSettings(oldTransport)
  await saveCodevalancheDesktopSettings(createDefaultCodevalancheDesktopSettings(), async () => answeredSettings("written"))
  release(answeredSettings("before-write"))
  await old
  let sentRevision: string | undefined
  await saveCodevalancheDesktopSettings(createDefaultCodevalancheDesktopSettings(), async (_url, init) => {
    sentRevision = init?.headers?.["x-codevalanche-settings-revision"]
    return answeredSettings("after-write")
  })
  assert.equal(sentRevision, "written")
})

test("a write with a lost acknowledgement cannot leave subsequent reads joined to a precommit answer", async (t) => {
  await rendererSession(t)
  let rejectPut!: (error: Error) => void
  const put = new Promise<ReturnType<typeof answeredSettings>>((_resolve, reject) => { rejectPut = reject })
  const pending: Array<(answer: ReturnType<typeof answeredSettings>) => void> = []
  const transport: Parameters<typeof fetchCodevalancheDesktopSettings>[0] = async (_url, init) => {
    if (init?.method === "PUT") return put
    return new Promise<ReturnType<typeof answeredSettings>>((resolve) => pending.push(resolve))
  }
  const write = saveCodevalancheDesktopSettings(createDefaultCodevalancheDesktopSettings(), transport, { attempts: 1 })
  const precommit = fetchCodevalancheDesktopSettings(transport)
  rejectPut(new Error("committed but reply lost"))
  assert.equal((await write).ok, false)
  const postcommit = fetchCodevalancheDesktopSettings(transport)
  pending[0]!(answeredSettings("before-commit"))
  pending[1]?.(answeredSettings("after-commit"))
  await precommit
  const fresh = await postcommit
  assert.equal(pending.length, 2, "unknown PUT completion invalidates read sharing too")
  assert.equal(fresh.revision, "after-commit")
})

test("the only observed revision remains a CAS constraint after an unconfirmed write", async (t) => {
  await rendererSession(t)
  let release!: (answer: ReturnType<typeof answeredSettings>) => void
  const old = fetchCodevalancheDesktopSettings(async () => new Promise<ReturnType<typeof answeredSettings>>((resolve) => { release = resolve }))
  await saveCodevalancheDesktopSettings(createDefaultCodevalancheDesktopSettings(), async () => { throw new Error("reply lost") }, { attempts: 1 })
  release(answeredSettings("known-before-write"))
  await old
  let revision: string | undefined
  await saveCodevalancheDesktopSettings(createDefaultCodevalancheDesktopSettings(), async (_url, init) => {
    revision = init?.headers?.["x-codevalanche-settings-revision"]
    return answeredSettings("confirmed")
  })
  assert.equal(revision, "known-before-write", "a possibly stale CAS token is safer than an unconditional write")
})

test("closing a Settings owner releases the pending fetch immediately without retry", async (t) => {
  const owner = new AbortController()
  let requests = 0
  let released = 0
  const started = performance.now()
  const operation = fetchCodevalancheDesktopSettings(async (_url, init) => {
    requests += 1
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        released += 1
        reject(init.signal?.reason)
      }, { once: true })
    })
  }, { signal: owner.signal, deadlineMs: 100, attempts: 2 })
  owner.abort()
  // Allow abort handlers to settle; no timer/deadline is needed for cleanup.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(released, 1, "an abandoned Settings request still occupies its transport slot")
  const result = await operation
  assert.equal(requests, 1, "owner cancellation must never create a retry")
  assert.equal(result.error, "settings_request_cancelled")
  assert.equal(result.writable, false)
  t.diagnostic(`abandoned transport released and settled in ${(performance.now() - started).toFixed(2)} ms`)
})

test("an already closed Settings owner starts no request", async () => {
  const owner = new AbortController()
  owner.abort()
  let requests = 0
  const result = await fetchCodevalancheDesktopSettings(async () => {
    requests += 1
    throw Error("must not request")
  }, { signal: owner.signal })
  assert.equal(requests, 0)
  assert.equal(result.error, "settings_request_cancelled")
})

test("a transport deadline still retries once and remains a timeout, not owner cancellation", async () => {
  let requests = 0
  const result = await fetchCodevalancheDesktopSettings(async (_url, init) => {
    requests += 1
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
    })
  }, { deadlineMs: 5 })
  assert.equal(requests, 2)
  assert.equal(result.error, "settings_request_timed_out")
})

test("owner cancellation while a body settles cannot adopt its settings revision", async () => {
  const owner = new AbortController()
  const result = await fetchCodevalancheDesktopSettings(async () => ({
    ok: true,
    json: async () => { owner.abort(); return { ok: true, settings: createDefaultCodevalancheDesktopSettings(), revision: "obsolete-owner", writable: true } },
  }), { signal: owner.signal })
  assert.equal(result.error, "settings_request_cancelled")
  assert.equal(result.revision, null)
})

test("owner cancellation in the completion microtasks is rechecked before the Settings revision is adopted", async () => {
  const owner = new AbortController()
  const result = await fetchCodevalancheDesktopSettings(async () => ({
    ok: true,
    json: async () => {
      let turns = 4
      const advance = () => { if (--turns === 0) owner.abort(); else queueMicrotask(advance) }
      queueMicrotask(advance)
      return { ok: true, settings: createDefaultCodevalancheDesktopSettings(), revision: "abandoned-completion", writable: true }
    },
  }), { signal: owner.signal })
  assert.equal(owner.signal.aborted, true)
  assert.equal(result.error, "settings_request_cancelled")
  assert.equal(result.revision, null)
})
