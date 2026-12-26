/**
 * Astra, audit 5 (23 Dec 2026): one loss of 4 KB followed by eight frames was
 * shown as 32 KB. The host repeats its running total on every frame and the
 * Terminal added the totals up.
 */
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

const settle = () => new Promise((resolve) => setImmediate(resolve))
const workspaceRoot = "C:/synthetic"

async function openTerminal(t: TestContext) {
  const owner = { kind: "user", seam: "user_terminal_ui", agentId: null, agentLabel: null, agentRunId: null }
  const session = (sessionId: string) => ({ sessionId, owner, shell: "powershell", cwd: workspaceRoot, workspaceRoot, pid: 4242, startedAt: "2026-09-10T08:00:00.000Z" })
  let emit: (event: unknown) => void = () => {}
  let replay: unknown = null
  const forbidden = () => { throw new Error("not part of this test") }
  const scope = globalThis as Record<string, unknown>
  const before = { window: scope.window, codevalancheDesktop: scope.codevalancheDesktop }
  scope.window = new EventTarget()
  scope.codevalancheDesktop = { platform: "win32", pty: {
    plan: forbidden, start: forbidden, write: forbidden, resize: forbidden, interrupt: forbidden, close: forbidden,
    replay: async () => ({ ok: true, replay }),
    list: async () => ({ ok: true, sessions: [session("s1"), session("s2")], ended: [] }),
    subscribe: (listener: typeof emit) => { emit = listener; return () => {} },
  } }
  const host = createHookHost()
  host.react.useSyncExternalStore = (_subscribe: unknown, read: () => unknown) => read()
  t.after(() => { host.dispose(); Object.assign(scope, before) })
  const { useCodevalancheStudioPtySessions: hook } = loadWholeModule("app/studio/_components/useCodevalancheStudioPtySessions.ts", {
    react: host.react,
    "./codevalancheStudioCliSignInTerminal": { subscribeCodevalancheStudioCliSignInTerminalRequests: () => () => {}, takeCodevalancheStudioCliSignInTerminalRequest: () => null },
    "./useCodevalancheStudioLaunchServerTabs.ts": { useCodevalancheStudioLaunchServerTabs: () => {} },
  })
  const input = { workspaceRoot }
  const show = () => host.render(() => hook(input))
  show()
  await settle()
  const offsets = new Map<string, number>()
  const send = async (sessionId: string, runningTotal: number, data = "x".repeat(1024)) => {
    const fromOffset = offsets.get(sessionId) ?? 0
    const event = {
      type: "data", sessionId, data, fromOffset, toOffset: fromOffset + data.length,
      drops: runningTotal > 0 ? { droppedBytes: runningTotal, droppedChunks: 1 } : null,
    }
    offsets.set(sessionId, event.toOffset)
    emit(event)
    await show().flushSession(sessionId)
    return event
  }
  return {
    show, send,
    repeat: async (event: { sessionId: string }) => { emit(event); await show().flushSession(event.sessionId) },
    missing: (sessionId: string) => {
      show().activateTab(sessionId)
      return show().outputNotice?.missingBytes ?? 0
    },
    attach: (sessionId: string) => show().registerWriter(sessionId, async () => {}),
    detach: (sessionId: string) => show().registerWriter(sessionId, null),
    reattach: async (sessionId: string, evicted: number) => {
      const produced = offsets.get(sessionId) ?? 0
      replay = {
        status: "gap", requestedFromOffset: 0, fromOffset: evicted, toOffset: produced,
        data: "x".repeat(produced - evicted), missingBytes: evicted, producedBytes: produced, retainedFromOffset: evicted,
      }
      await show().reattachSession(sessionId)
      await settle()
    },
  }
}

test("one loss is counted once, however many frames repeat the running total", async (t) => {
  const terminal = await openTerminal(t)
  terminal.attach("s1")
  await terminal.send("s1", 0)
  assert.equal(terminal.missing("s1"), 0)
  for (let frame = 0; frame < 8; frame += 1) {
    const event = await terminal.send("s1", 4096)
    assert.equal(terminal.missing("s1"), 4096)
    await terminal.repeat(event)
    assert.equal(terminal.missing("s1"), 4096)
  }
  for (let frame = 0; frame < 4; frame += 1) await terminal.send("s1", 5120)
  assert.equal(terminal.missing("s1"), 5120)
})

test("each session has its own count", async (t) => {
  const terminal = await openTerminal(t)
  terminal.attach("s1")
  terminal.attach("s2")
  await terminal.send("s1", 4096)
  await terminal.send("s2", 0)
  assert.equal(terminal.missing("s2"), 0)
  await terminal.send("s2", 100)
  assert.equal(terminal.missing("s2"), 100)
  assert.equal(terminal.missing("s1"), 4096)
})

test("history the host no longer has adds to its own loss, once per reopened screen", async (t) => {
  const terminal = await openTerminal(t)
  terminal.attach("s1")
  for (let frame = 0; frame < 3; frame += 1) await terminal.send("s1", 4096)
  for (let visit = 0; visit < 3; visit += 1) {
    terminal.detach("s1")
    terminal.attach("s1")
    await terminal.reattach("s1", 1000)
    assert.equal(terminal.missing("s1"), 5096)
    await terminal.send("s1", 4096)
    assert.equal(terminal.missing("s1"), 5096)
  }
})
