import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough, Writable } from "node:stream"
import test from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import {
  CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
  type CodevalancheComputerUseRequestEnvelope,
  type CodevalancheComputerUseResponseEnvelope,
} from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import {
  createCodevalancheDesktopComputerUseHostClient,
  type CodevalancheDesktopComputerUseChild,
  type CodevalancheDesktopComputerUseSpawn,
} from "../../lib/desktop/codevalancheDesktopComputerUseHost.ts"
import {
  createCodevalancheDesktopComputerUseRuntime,
  describeComputerUseRequest,
  describeComputerUseTransportFailure,
} from "../../lib/desktop/codevalancheDesktopComputerUseRuntime.ts"
import {
  CODEVALANCHE_WORKSPACE_COMPUTER_USE_ACTION_KEYS,
  readCodevalancheWorkspaceComputerUseSession,
  recordCodevalancheWorkspaceNativeComputerUseSession,
} from "../../lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"

type FakeChild = Omit<CodevalancheDesktopComputerUseChild, "stdout" | "stderr"> & {
  stdout: PassThrough
  stderr: PassThrough
  written: string[]
  emitLine: (line: string) => void
  exit: () => void
  /** Make every later stdin write fail its callback, the way a dead pipe does. */
  failWrites: (error: Error) => void
  killed: boolean
}

function createFakeChild(): FakeChild {
  const events = new EventEmitter()
  const stdout = new PassThrough()
  const written: string[] = []
  let writeFailure: Error | null = null
  const child = {
    stdin: new Writable({
      write(chunk, _encoding, callback) {
        if (writeFailure) {
          callback(writeFailure)
          return false
        }
        written.push(String(chunk))
        callback()
        return true
      },
    }),
    stdout,
    stderr: new PassThrough(),
    kill: () => {
      child.killed = true
      return true
    },
    once: (event: string, listener: (...args: unknown[]) => void) => events.once(event, listener),
    written,
    emitLine: (line: string) => stdout.write(`${line}\n`),
    // Node's own order: `exit` says the process is gone, `close` says its stdio
    // is drained, and `close` always follows. The client's terminal point is
    // `close` precisely so a reply still in the pipe at `exit` is not lost, so a
    // fake that only emitted `exit` could not grade that.
    exit: () => {
      events.emit("exit")
      setImmediate(() => events.emit("close"))
    },
    failWrites: (error: Error) => {
      writeFailure = error
    },
    killed: false,
  } as unknown as FakeChild
  return child
}

function helloLine(requestId: string): string {
  return JSON.stringify({
    protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
    requestId,
    response: {
      type: "hello",
      capabilities: {
        platform: "windows",
        capture: true,
        accessibility: true,
        input: true,
        globalEscape: true,
        screenRecordingPermission: "not_required",
        accessibilityPermission: "not_required",
      },
    },
  })
}

function envelope(requestId: string, runId = "run-1"): CodevalancheComputerUseRequestEnvelope {
  return {
    protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
    requestId,
    runId,
    turnId: "turn-1",
    request: { type: "hello" },
  }
}

test("the host client respawns after the host process exits instead of staying dead", async () => {
  const children: FakeChild[] = []
  const spawnImpl: CodevalancheDesktopComputerUseSpawn = () => {
    const child = createFakeChild()
    children.push(child)
    return child
  }
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/codevalanche-computer-use-host.exe",
    stateDir: "C:/fake/state",
    env: {},
    spawnImpl,
  })
  const first = client.request(envelope("request-1"))
  children[0]!.emitLine(helloLine("request-1"))
  assert.equal((await first).response.type, "hello")

  children[0]!.exit()
  await new Promise((resolve) => setImmediate(resolve))

  const second = client.request(envelope("request-2"))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(children.length, 2, "a crashed host must be replaced by a fresh child")
  children[1]!.emitLine(helloLine("request-2"))
  assert.equal((await second).response.type, "hello")
  await client.stop()
})

test("the host client stops respawning once the crash loop exceeds its budget", async () => {
  const children: FakeChild[] = []
  const spawnImpl: CodevalancheDesktopComputerUseSpawn = () => {
    const child = createFakeChild()
    children.push(child)
    return child
  }
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/codevalanche-computer-use-host.exe",
    stateDir: "C:/fake/state",
    env: {},
    spawnImpl,
    maxRestarts: 2,
  })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const rejected = assert.rejects(client.request(envelope(`request-${attempt}`)))
    await new Promise((resolve) => setImmediate(resolve))
    children.at(-1)!.exit()
    await rejected
  }
  assert.equal(children.length, 3, "one initial child plus the restart budget")
  await assert.rejects(
    client.request(envelope("request-final")),
    /computer_use_host_unavailable/u,
  )
  await client.stop()
})

test("an explicitly stopped host client never respawns", async () => {
  const children: FakeChild[] = []
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/codevalanche-computer-use-host.exe",
    stateDir: "C:/fake/state",
    env: {},
    spawnImpl: () => {
      const child = createFakeChild()
      children.push(child)
      return child
    },
  })
  await client.stop()
  await assert.rejects(client.request(envelope("request-1")), /computer_use_host_stopped/u)
  assert.equal(children.length, 1)
})

test("a transport failure becomes a Computer Use error the run and the panel can read", async () => {
  const runtime = createCodevalancheDesktopComputerUseRuntime({
    env: {},
    readSettingsEnabled: async () => true,
    host: {
      request: () => Promise.reject(new Error("computer_use_host_request_timed_out")),
      stop: async () => {},
    },
  })
  runtime.bindRunWorkspace("run-transport", "workspace-transport")
  const response = await runtime.host.request({
    protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
    requestId: "request-transport",
    runId: "run-transport",
    turnId: "turn-1",
    request: { type: "observe", sessionId: "session-1" },
  })
  assert.equal(response.response.type, "error")
  assert.equal(
    response.response.type === "error" ? response.response.error.code : null,
    "interrupted",
  )
  assert.match(
    response.response.type === "error" ? response.response.error.message : "",
    /did not answer/u,
  )
  const recorded = readCodevalancheWorkspaceComputerUseSession("workspace-transport")
  assert.equal(recorded?.source, "native")
  assert.equal(recorded?.source === "native" ? recorded.status : null, "failed")
  assert.equal(recorded?.source === "native" ? recorded.failure : null, "interrupted")
})

test("an app approval nobody answers releases the waiting tool call", { timeout: 20_000 }, async () => {
  const approvalRequired: CodevalancheComputerUseResponseEnvelope = {
    protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
    requestId: "request-approval",
    response: {
      type: "error",
      error: {
        code: "app_approval_required",
        message: "Codevalanche needs your approval before it controls this application.",
        retryable: false,
      },
    },
  }
  const runtime = createCodevalancheDesktopComputerUseRuntime({
    env: {},
    readSettingsEnabled: async () => true,
    approvalTimeoutMs: 30,
    host: {
      request: async (envelope) => envelope.request.type === "list_apps"
        ? { protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION, requestId: envelope.requestId, response: { type: "apps", apps: [{ id: "app-1", displayName: "Fixture", identity: { canonicalId: "fixture", digest: "a".repeat(64) }, isRunning: true,
            windows: [{ id: "window-1", appId: "app-1", title: "Fixture", bounds: { x: 0, y: 0, width: 100, height: 100 }, scaleFactor: 1, controlTier: "full" }] }] } }
        : approvalRequired,
      stop: async () => {},
    },
  })
  runtime.bindRunWorkspace("run-approval", "workspace-approval")
  const response = await runtime.host.request({
    protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
    requestId: "request-approval",
    runId: "run-approval",
    turnId: "turn-1",
    request: { type: "begin_session", appId: "app-1", windowId: "window-1", grantId: "grant-1" },
  })
  assert.equal(response.response.type, "error")
  assert.equal(
    response.response.type === "error" ? response.response.error.code : null,
    "interrupted",
  )
  assert.match(
    response.response.type === "error" ? response.response.error.message : "",
    /stopped waiting/u,
  )
  const recorded = readCodevalancheWorkspaceComputerUseSession("workspace-approval")
  assert.equal(recorded?.source === "native" ? recorded.status : null, "failed")
})

test("a second approval on one workspace releases the first waiter instead of orphaning it", { timeout: 20_000 }, async () => {
  let grantId = "grant-1"
  const runtime = createCodevalancheDesktopComputerUseRuntime({
    env: {},
    readSettingsEnabled: async () => true,
    approvalTimeoutMs: 60_000,
    host: {
      request: async (input) => ({
        protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
        requestId: input.requestId,
        response: {
          type: "error",
          error: {
            code: "app_approval_required",
            message: "Codevalanche needs your approval before it controls this application.",
            retryable: false,
          },
        },
      }),
      stop: async () => {},
    },
  })
  runtime.bindRunWorkspace("run-two", "workspace-two")
  const first = runtime.host.request({
    protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
    requestId: "request-first",
    runId: "run-two",
    turnId: "turn-1",
    request: { type: "begin_session", appId: "app-1", windowId: "window-1", grantId },
  })
  await new Promise((resolve) => setImmediate(resolve))
  grantId = "grant-2"
  void runtime.host.request({
    protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
    requestId: "request-second",
    runId: "run-two",
    turnId: "turn-1",
    request: { type: "begin_session", appId: "app-2", windowId: "window-2", grantId },
  })
  const settled = await Promise.race([
    first,
    new Promise<"orphaned">((resolve) => setTimeout(() => resolve("orphaned"), 250).unref?.()),
  ])
  assert.notEqual(settled, "orphaned", "the superseded approval must not hang forever")
  assert.equal(typeof settled === "object" ? settled.response.type : null, "error")
})

test("the approval line says what is about to happen and never echoes typed text", () => {
  assert.deepEqual(
    describeComputerUseRequest({
      type: "begin_session",
      appId: "app-1",
      windowId: "window-1",
      grantId: "grant-1",
    }),
    { key: "studio.core.computerUseActionTakeControl" },
  )
  assert.deepEqual(
    describeComputerUseRequest({ type: "observe", sessionId: "session-1" }),
    { key: "studio.core.computerUseActionScreenshot" },
  )
  assert.deepEqual(
    describeComputerUseRequest({
      type: "act",
      actions: [{ type: "click", x: 120, y: 48, button: "right", count: 1 }],
    }),
    { key: "studio.core.computerUseActionRightClick", params: { x: "120", y: "48" } },
  )
  assert.deepEqual(
    describeComputerUseRequest({
      type: "act",
      actions: [{ type: "click", x: 12, y: 8, button: "left", count: 2 }],
    }),
    { key: "studio.core.computerUseActionDoubleClick", params: { x: "12", y: "8" } },
  )
  assert.deepEqual(
    describeComputerUseRequest({ type: "act", actions: [{ type: "press", keys: ["ctrl", "s"] }] }),
    { key: "studio.core.computerUseActionPress", params: { keys: "ctrl+s" } },
  )

  const english = createCodevalancheTranslator("en")
  assert.equal(
    english.t("studio.core.computerUseActionRightClick", { x: "120", y: "48" }),
    "Right click at (120, 48) in this window",
  )
  // Coordinates travel as strings: a number placeholder is rendered through
  // Intl.NumberFormat, which turns the pixel column 1024 into "1,024".
  assert.equal(
    english.t("studio.core.computerUseActionClick", { x: "1024", y: "768" }),
    "Click at (1024, 768) in this window",
  )

  // A person reading the activity panel, and anyone else who can see the
  // workspace, must never be shown the characters the agent typed.
  const typed = describeComputerUseRequest({
    type: "act",
    actions: [{ type: "type", text: "hunter2-the-actual-password" }],
  })
  assert.deepEqual(typed, { key: "studio.core.computerUseActionType", params: { count: 27 } })
  assert.doesNotMatch(JSON.stringify(typed), /hunter2/u)
  assert.equal(
    english.t("studio.core.computerUseActionType", { count: 27 }),
    "Type 27 characters into the focused field",
  )
  assert.doesNotMatch(english.t("studio.core.computerUseActionType", { count: 27 }), /hunter2/u)
})

test("every Computer Use action line is translated, not English on a translated card", () => {
  // The approval card is localized around this row: a Romanian question above
  // it, Romanian buttons below it. A raw English sentence stored in the session
  // registry was the one line on that card the reader could not use, and no
  // gate caught it - the .tsx copy scanner does not walk lib/desktop.
  const english = createCodevalancheTranslator("en")
  const romanian = createCodevalancheTranslator("ro")
  assert.ok(CODEVALANCHE_WORKSPACE_COMPUTER_USE_ACTION_KEYS.length >= 16)
  for (const key of CODEVALANCHE_WORKSPACE_COMPUTER_USE_ACTION_KEYS) {
    assert.equal(english.has(key), true, `en is missing ${key}`)
    assert.equal(romanian.has(key), true, `ro is missing ${key}`)
    const values = { x: "10", y: "20", fromX: "1", fromY: "2", toX: "3", toY: "4", keys: "ctrl+s", count: 3 }
    const englishForm = english.t(key, values)
    const romanianForm = romanian.t(key, values)
    assert.notEqual(englishForm, key, `en renders ${key} as its own identifier`)
    assert.notEqual(romanianForm, key, `ro renders ${key} as its own identifier`)
    assert.notEqual(romanianForm, englishForm, `${key} was never translated into Romanian`)
    assert.doesNotMatch(romanianForm, /\{[a-zA-Z]+\}/u, `${key} left a placeholder unfilled in ro`)
  }
})

test("the session registry refuses an action line it cannot translate", () => {
  const recorded = recordCodevalancheWorkspaceNativeComputerUseSession({
    workspaceId: "workspace-action-key",
    sessionId: "session-action-key",
    status: "acting",
    appId: "app-1",
    appDisplayName: "Notepad",
    controlTier: "full",
    targetId: "window-1",
    targetTitle: "Untitled",
    // A key that is not in the declared set would render as its own identifier
    // on the card, so it is dropped rather than shown.
    action: { key: "studio.core.somethingNobodyDeclared" } as never,
    pendingDecision: null,
    failure: null,
  })
  assert.equal(recorded.action, null)

  const kept = recordCodevalancheWorkspaceNativeComputerUseSession({
    workspaceId: "workspace-action-key",
    sessionId: "session-action-key",
    status: "acting",
    appId: "app-1",
    appDisplayName: "Notepad",
    controlTier: "full",
    targetId: "window-1",
    targetTitle: "Untitled",
    action: { key: "studio.core.computerUseActionClick", params: { x: "10", y: "20" } },
    pendingDecision: null,
    failure: null,
  })
  assert.deepEqual(kept.action, {
    key: "studio.core.computerUseActionClick",
    params: { x: "10", y: "20" },
  })
})

test("every transport failure the host client can throw has copy a person can act on", () => {
  const cases = [
    ["computer_use_host_request_timed_out", "interrupted", true],
    ["computer_use_host_exited", "unavailable", true],
    ["computer_use_host_stopped", "unavailable", true],
    ["computer_use_host_write_failed", "unavailable", true],
    ["computer_use_host_unavailable", "unavailable", false],
    ["computer_use_host_spawn_failed", "unavailable", false],
    ["computer_use_protocol_mismatch", "protocol_mismatch", false],
    ["computer_use_host_response_too_large", "capture_failed", true],
    ["computer_use_request_id_duplicate", "request_invalid", true],
    ["something nobody has seen yet", "unavailable", true],
  ] as const
  for (const [reason, code, retryable] of cases) {
    const described = describeComputerUseTransportFailure(new Error(reason))
    assert.equal(described.code, code, reason)
    assert.equal(described.retryable, retryable, reason)
    assert.ok(described.message.length > 40, `${reason} needs copy, not an identifier`)
    assert.doesNotMatch(
      described.message,
      /computer_use_/u,
      `${reason} leaked an internal identifier into user-facing copy`,
    )
    assert.match(described.message, /[.!]$/u, `${reason} copy must be a sentence`)
  }
})

// ---------------------------------------------------------------------------
// Lot 7B — the Computer Use host on the extracted stdio mechanisms.
//
// The matrix (`_build/plan-20260912/lot7b/matrix.md`, rows D1/D2/D3/D11) found
// three things wrong with this client's transport, all of them invisible from
// the outside: stderr was opened as a pipe and never read, the 48 MiB bound was
// applied to the whole accumulated buffer instead of to one frame, and the
// terminal outcome was published from `exit` with no flush, so a reply that was
// already in the pipe was lost and the caller was told the host had died.
//
// Every error message below is the code it was before. The classification in
// `describeComputerUseTransportFailure` matches on EXACT equality, so the
// child's own diagnostics travel on `detail`, never appended to `message`.
// ---------------------------------------------------------------------------

test("a reply already in the pipe when the host exits is delivered, not lost to the exit", async () => {
  const children: FakeChild[] = []
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/codevalanche-computer-use-host.exe",
    stateDir: "C:/fake/state",
    env: {},
    spawnImpl: () => {
      const child = createFakeChild()
      children.push(child)
      return child
    },
  })
  const reply = client.request(envelope("request-ordered"))
  // The host answers and then dies: the reply is written but still in the pipe
  // when `exit` fires, and only arrives before `close`. Corking is how a fake
  // reproduces that window, and it is the ordinary shape of a host that finishes
  // its work and exits. Publishing the refusal from `exit` reported
  // `computer_use_host_exited` for a request the host had answered.
  children[0]!.stdout.cork()
  children[0]!.emitLine(helloLine("request-ordered"))
  children[0]!.exit()
  children[0]!.stdout.uncork()
  assert.equal((await reply).response.type, "hello")
  await client.stop()
})

test("the host stderr is drained and attributed, and the message stays the classified code", async () => {
  const children: FakeChild[] = []
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/codevalanche-computer-use-host.exe",
    stateDir: "C:/fake/state",
    env: {},
    spawnImpl: () => {
      const child = createFakeChild()
      children.push(child)
      return child
    },
  })
  const reply = client.request(envelope("request-stderr"))
  children[0]!.stderr.write("capture backend faulted: DXGI_ERROR_ACCESS_LOST\n")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    (children[0]!.stderr as PassThrough).readableLength,
    0,
    "an unread stderr pipe is a host that blocks on write and then dies to the wrong timeout",
  )
  children[0]!.exit()
  const error = await reply.then(() => null, (caught: unknown) => caught as Error & { detail?: string })
  assert.equal(error?.message, "computer_use_host_exited", "the classified code must not grow a stderr tail")
  assert.match(String(error?.detail ?? ""), /DXGI_ERROR_ACCESS_LOST/u)
  await client.stop()
})

test("stderr is redacted before it is retained", async () => {
  const children: FakeChild[] = []
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/codevalanche-computer-use-host.exe",
    stateDir: "C:/fake/state",
    env: {},
    spawnImpl: () => {
      const child = createFakeChild()
      children.push(child)
      return child
    },
  })
  const reply = client.request(envelope("request-secret"))
  children[0]!.stderr.write("start failed: CODEVALANCHE_API_KEY=sk-live-notreal12345\n")
  await new Promise((resolve) => setImmediate(resolve))
  children[0]!.exit()
  const error = await reply.then(() => null, (caught: unknown) => caught as Error & { detail?: string })
  const detail = String(error?.detail ?? "")
  assert.ok(!detail.includes("sk-live-notreal12345"), detail)
  assert.match(detail, /\[REDACTED\]/u)
  await client.stop()
})

test("the response bound applies to one frame, so many concurrent replies in one chunk are fine", async () => {
  const children: FakeChild[] = []
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/codevalanche-computer-use-host.exe",
    stateDir: "C:/fake/state",
    env: {},
    spawnImpl: () => {
      const child = createFakeChild()
      children.push(child)
      return child
    },
    maxResponseFrameBytes: 512,
  })
  const first = client.request(envelope("request-a"))
  const second = client.request(envelope("request-b"))
  // Two complete frames whose TOTAL is over the bound. The old whole-buffer
  // check refused this; the per-frame bound must not.
  children[0]!.stdout.write(`${helloLine("request-a")}\n${helloLine("request-b")}\n`)
  assert.equal((await first).response.type, "hello")
  assert.equal((await second).response.type, "hello")
  await client.stop()
})

test("one oversized frame is refused with the bytes it discarded named", async () => {
  const children: FakeChild[] = []
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/codevalanche-computer-use-host.exe",
    stateDir: "C:/fake/state",
    env: {},
    spawnImpl: () => {
      const child = createFakeChild()
      children.push(child)
      return child
    },
    maxResponseFrameBytes: 256,
  })
  const reply = client.request(envelope("request-huge"))
  children[0]!.stdout.write("x".repeat(4096))
  const error = await reply.then(() => null, (caught: unknown) => caught as Error & { detail?: string })
  assert.equal(error?.message, "computer_use_host_response_too_large")
  assert.match(String(error?.detail ?? ""), /4096 bytes/u)
  assert.equal(children[0]!.killed, true, "an over-bound host is torn down, not left writing")
  await client.stop()
})

test("a host that cannot be spawned refuses the request instead of throwing from the factory", async () => {
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/absent.exe",
    stateDir: "C:/fake/state",
    env: {},
    spawnImpl: () => {
      throw new Error("ENOENT")
    },
  })
  await assert.rejects(client.request(envelope("request-absent")), /computer_use_host_spawn_failed/u)
  await client.stop()
})

test("a host that dies mid-write settles every waiter exactly once", async () => {
  const children: FakeChild[] = []
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/codevalanche-computer-use-host.exe",
    stateDir: "C:/fake/state",
    env: {},
    spawnImpl: () => {
      const child = createFakeChild()
      children.push(child)
      return child
    },
  })
  children[0]!.failWrites(new Error("EPIPE"))
  const first = client.request(envelope("request-1"))
  const second = client.request(envelope("request-2"))
  const outcomes = await Promise.all(
    [first, second].map((promise) => promise.then(() => "resolved", () => "refused")),
  )
  assert.deepEqual(outcomes, ["refused", "refused"])
  await client.stop()
})

test("teardown while a request is in flight refuses it once and never resurrects it", async () => {
  const children: FakeChild[] = []
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/codevalanche-computer-use-host.exe",
    stateDir: "C:/fake/state",
    env: {},
    spawnImpl: () => {
      const child = createFakeChild()
      children.push(child)
      return child
    },
  })
  const reply = client.request(envelope("request-teardown"))
  await client.stop()
  await assert.rejects(reply, /computer_use_host_stopped/u)
  // A late answer after teardown must change nothing.
  children[0]!.emitLine(helloLine("request-teardown"))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(children[0]!.killed, true)
  await assert.rejects(client.request(envelope("request-after")), /computer_use_host_stopped/u)
})

test("a result that arrives after its own timeout does not settle the request twice", async () => {
  const children: FakeChild[] = []
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/codevalanche-computer-use-host.exe",
    stateDir: "C:/fake/state",
    env: {},
    spawnImpl: () => {
      const child = createFakeChild()
      children.push(child)
      return child
    },
    requestTimeoutMs: 5,
  })
  const reply = client.request(envelope("request-race"))
  await assert.rejects(reply, /computer_use_host_request_timed_out/u)
  // The host answers late. Nothing may re-settle, and nothing may throw out of
  // band on a slot that is already gone.
  children[0]!.emitLine(helloLine("request-race"))
  await new Promise((resolve) => setImmediate(resolve))
  await client.stop()
})

test("an invalid reply refuses the waiter, tears the host down and lets the next request respawn", async () => {
  const children: FakeChild[] = []
  const client = createCodevalancheDesktopComputerUseHostClient({
    executablePath: "C:/fake/codevalanche-computer-use-host.exe",
    stateDir: "C:/fake/state",
    env: {},
    spawnImpl: () => {
      const child = createFakeChild()
      children.push(child)
      return child
    },
  })
  const reply = client.request(envelope("request-invalid"))
  children[0]!.emitLine("{not json")
  await assert.rejects(reply)
  assert.equal(children[0]!.killed, true)
  const second = client.request(envelope("request-next"))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(children.length, 2, "an invalid frame kills the host, it does not kill the feature")
  children[1]!.emitLine(helloLine("request-next"))
  assert.equal((await second).response.type, "hello")
  await client.stop()
})
