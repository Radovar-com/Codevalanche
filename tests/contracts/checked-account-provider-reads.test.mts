import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import test from "node:test"
import { createCodevalancheSubscriptionUsageStore } from "../../app/studio/_components/codevalancheSubscriptionUsageStore.ts"
import { buildCodevalancheSubscriptionRings } from "../../app/studio/_components/codevalancheSubscriptionRingsModel.ts"
import { getEnvironment } from "../../lib/config/environment.ts"
import { createBrowserRemoteStreams } from "../../lib/browser-remote/browserRemoteStreams.ts"
import { projectIdentityUser } from "../../lib/codevalanche/accounts/accountIdentityService.ts"
import { isCodevalancheRealAccountSession } from "../../lib/codevalanche/session/codevalancheAccountSession.ts"
import { getCodevalancheSessionSnapshot, refreshCodevalancheSession, resetCodevalancheSessionStoreForTesting } from "../../lib/codevalanche/session/codevalancheSessionStore.ts"
import { verifyCodevalancheSessionSync } from "../../lib/codevalanche/session/sessionCrypto.ts"
import { readWebRemoteOptions } from "../../web-remote/ui/data.ts"

const NOW = Date.parse("2026-11-20T12:00:00.000Z")
const window = (windowName: unknown, usedPercent: number, windowMinutes: number) =>
  ({ windowName, usedPercent, windowMinutes, resetsAt: NOW / 1000 + 3600, observedAt: NOW })

async function rings(providers: Record<string, unknown>) {
  const store = createCodevalancheSubscriptionUsageStore({
    now: () => NOW, setTimer: () => null, clearTimer: () => {}, isVisible: () => true,
    subscribeWake: () => () => {}, subscribeChanges: () => () => {}, afterBoot: read => read(),
    fetchImpl: async url => ({ ok: true, json: async () => url.includes("/usage") ? { ok: true, providers }
      : url.includes("/inventory") ? { ok: true, inventory: { providers: [{ providerId: "codex", runtime: { status: "ready", authMode: "chatgpt" } }] } }
        : { ok: true, accounts: [] } }),
  })
  const stop = store.subscribe(() => {})
  try {
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
    const { accounts, nowMs } = store.getSnapshot()
    return buildCodevalancheSubscriptionRings({ accounts, nowMs })
  } finally { stop() }
}

test("one usage window with an unreadable name does not take the subscription rings away", async () => {
  const good = await rings({ codex: { rateLimitObservedAt: NOW, rateLimitWindows: [window("weekly", 25, 10_080)] } })
  assert.equal(good.length, 1)
  const mixed = await rings({ codex: { rateLimitObservedAt: NOW, rateLimitWindows: [window({ broken: true }, 1, 60), window("weekly", 25, 10_080)] } })
  assert.equal(mixed.length, 1)
  assert.deepEqual(mixed[0]!.outer, good[0]!.outer)
})

test("an Antigravity date outside the calendar does not take the other rings away", async () => {
  const shown = await rings({
    codex: { rateLimitObservedAt: NOW, rateLimitWindows: [window("weekly", 25, 10_080)] },
    antigravity: { rateLimitObservedAt: NOW, rateLimitWindows: [{ windowName: "gemini-weekly", usedPercent: 10, resetsAt: 1e300 }] },
  })
  assert.equal(shown.length, 1)
})

test("a damaged profile field is missing, and the signed-in account stays", async t => {
  resetCodevalancheSessionStoreForTesting()
  t.after(resetCodevalancheSessionStoreForTesting)
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, session: { tenantId: "t", userId: "u", email: 7, displayName: { a: 1 }, avatarUrl: null } }))
  await refreshCodevalancheSession()
  const read = getCodevalancheSessionSnapshot()
  assert.equal(read.error, null)
  assert.equal(isCodevalancheRealAccountSession(read.session), false)
  assert.deepEqual(read.session, { tenantId: "t", userId: "u", email: null, displayName: null, avatarUrl: null })
})

test("a signed session without a readable identity is refused, not thrown", t => {
  const previous = getEnvironment().CODEVALANCHE_SESSION_SECRET
  const secret = getEnvironment().CODEVALANCHE_SESSION_SECRET = "checked-reads-session-secret-".padEnd(64, "0")
  t.after(() => { if (previous === undefined) delete getEnvironment().CODEVALANCHE_SESSION_SECRET; else getEnvironment().CODEVALANCHE_SESSION_SECRET = previous })
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  for (const claims of [null, { userId: "u", expiresAt }, { tenantId: "t", userId: 7, expiresAt }]) {
    const payload = Buffer.from(JSON.stringify({ claims, jti: "one" })).toString("base64url")
    assert.equal(verifyCodevalancheSessionSync(`${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`), null)
  }
})

test("an account created at an impossible time has no date instead of no account", () => {
  assert.equal(projectIdentityUser({ id: "u", createdTimestamp: 1e300 }).createdAt, null)
  assert.equal(projectIdentityUser({ id: "u", createdTimestamp: NOW }).createdAt, "2026-11-20T12:00:00.000Z")
})

test("one conversation the browser cannot read does not hide the others", () => {
  const good = { id: "a", workspaceId: "w", title: "Good", messages: [{ id: "m", role: "user", body: "hi" }] }
  const body = (extra: unknown) => ({ ok: true, workspaces: [{ id: "w", rootDir: "D:/w" }], conversations: [extra, good] })
  for (const broken of [null, { ...good, id: "b", title: null }, { ...good, id: "b", messages: [{ id: "m", role: "system", body: "x" }] }]) {
    assert.deepEqual(readWebRemoteOptions(body(broken)).conversations.map(row => row.id), ["a"])
  }
  assert.throws(() => readWebRemoteOptions(body(good)), /web_remote_options_invalid/)
})

test("a run whose state cannot be read is reported, not shown as running forever", async () => {
  let reads = 0
  const fetcher = createBrowserRemoteStreams(async () => {
    if (++reads > 3) throw new Error("still waiting")
    return Response.json({ requestId: "r", ok: true, runId: "run_1", state: { runId: "run_1", status: { a: 1 } },
      page: { v: 1, afterSeq: 0, nextAfterSeq: 0, headSeq: 0, complete: true, events: [] } })
  }, { origin: "https://pc.test", visibility: null, waitForPoll: async () => {} })
  const shown = await (await fetcher("https://pc.test/api/codevalanche-desktop/agent/runs/run_1/events/stream")).text()
  assert.match(shown, /browser_remote_stream_read_unavailable/)
  assert.equal(reads, 1)
})
