/**
 * #199 (13 Oct 2026): the Computer Use PiP said "Computer Use stopped." and
 * cleared the screenshot whatever the Stop request came to -- a refusal, a
 * sidecar that did not answer, a network error. Computer Use moves the
 * person's mouse and keyboard, so a false "stopped" is a safety problem.
 *
 * Now "stopped" needs an OK answer AND a confirmed state: the runtime reports
 * which session is still live after the host confirmed the stop
 * (`activeSessionId`), and the PiP claims "stopped" only when that is null.
 * Otherwise it keeps the screenshot and says Stop did not work.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import { requestComputerUsePipStop } from "../../app/studio/computer-use-pip/computerUsePipPolling.ts"
import {
  CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version,
  type CodevalancheComputerUseApplication,
  type CodevalancheComputerUseRequestEnvelope,
  type CodevalancheComputerUseResponseEnvelope,
} from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import type { CodevalancheDesktopComputerUseHostPort } from "../../lib/desktop/codevalancheDesktopComputerUseAuthority.ts"
import { createCodevalancheDesktopComputerUseRuntime } from "../../lib/desktop/codevalancheDesktopComputerUseRuntime.ts"
import { clearCodevalancheWorkspaceComputerUseSession } from "../../lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function answering(status: number, body: unknown): typeof fetch {
  return (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })) as typeof fetch
}

test("#199: the PiP's Stop is 'stopped' only on an OK answer with no live session left", async () => {
  const requests: Array<{ url: string; body: unknown }> = []
  const recording: typeof fetch = (async (url: string, init?: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({ ok: true, activeSessionId: null }), { status: 200 })
  }) as typeof fetch
  assert.equal(await requestComputerUsePipStop({ fetchImpl: recording }), "stopped")
  assert.deepEqual(requests, [{ url: "/api/codevalanche-desktop/computer-use", body: { action: "stop", request: null } }])
})

test("#199: a refused, unanswered or unconfirmed Stop is 'failed', never 'stopped'", async () => {
  const cases: ReadonlyArray<readonly [string, typeof fetch]> = [
    ["the host refused the stop", answering(409, { ok: false, error: "computer_use_stop_failed" })],
    ["the authority is unavailable", answering(503, { ok: false, error: "computer_use_authority_unavailable" })],
    ["a session is still live", answering(200, { ok: true, activeSessionId: "session-2" })],
    ["no confirmed state in the answer", answering(200, { ok: true })],
    ["an answer that is not JSON", answering(200, "<html>")],
    ["the request never got an answer", (async () => { throw new TypeError("fetch failed") }) as typeof fetch],
  ]
  for (const [name, fetchImpl] of cases) {
    assert.equal(await requestComputerUsePipStop({ fetchImpl }), "failed", name)
  }
})

function runtimeFixture(stopReply: "session_stopped" | "error") {
  const workspaceId = "pip-stop-199-workspace"
  const runId = "pip-stop-199-run"
  clearCodevalancheWorkspaceComputerUseSession(workspaceId)
  const app: CodevalancheComputerUseApplication = {
    id: "app-notepad",
    identity: { canonicalId: "windows-exe:notepad.exe", digest: "d".repeat(64) },
    displayName: "Notepad.exe",
    isRunning: true,
    windows: [{ id: "window-1", appId: "app-notepad", title: "Untitled - Notepad", bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1, controlTier: "full" }],
  }
  const host: CodevalancheDesktopComputerUseHostPort = {
    async request(envelope) {
      const request = envelope.request
      const reply = (response: CodevalancheComputerUseResponseEnvelope["response"]) =>
        ({ protocolVersion: version, requestId: envelope.requestId, response })
      switch (request.type) {
        case "hello":
          return reply({ type: "hello", capabilities: { platform: "windows", capture: true, accessibility: true, input: true, globalEscape: true, screenRecordingPermission: "not_required", accessibilityPermission: "granted" } })
        case "list_apps":
          return reply({ type: "apps", apps: [app] })
        case "list_rules":
          return reply({ type: "rules", rules: [] })
        case "begin_session":
          return reply({ type: "session_started", session: { id: "session-199", runId: envelope.runId, turnId: envelope.turnId, target: app.windows[0]!, startedAtMs: 1 } })
        case "stop_session":
          return stopReply === "session_stopped"
            ? reply({ type: "session_stopped", sessionId: String(request.sessionId), reason: String(request.reason) })
            : reply({ type: "error", error: { code: "unavailable", message: "busy", retryable: true } })
        default:
          return reply({ type: "error", error: { code: "request_invalid", message: `unexpected ${request.type}`, retryable: false } })
      }
    },
    stop: async () => {},
    onEvent: () => () => {},
  }
  const runtime = createCodevalancheDesktopComputerUseRuntime({
    env: {},
    host,
    readSettingsEnabled: async () => true,
    log: () => {},
  })
  runtime.bindRunWorkspace(runId, workspaceId)
  let serial = 0
  const request = (body: Record<string, unknown> & { type: string }) => runtime.host.request({
    protocolVersion: version,
    requestId: `pip-stop-199-${++serial}`,
    runId,
    turnId: "turn-1",
    request: body,
  } satisfies CodevalancheComputerUseRequestEnvelope)
  return { runtime, request, appId: app.id }
}

test("#199: the runtime's Stop answer names the session still live: none after the host confirmed it", async () => {
  const f = runtimeFixture("session_stopped")
  await f.request({ type: "list_apps" })
  const started = await f.request({ type: "begin_session", appId: f.appId, windowId: "window-1", grantId: "grant-199" })
  assert.equal(started.response.type, "session_started")
  assert.equal(f.runtime.readSnapshot().activeSession?.id, "session-199")
  assert.deepEqual(await f.runtime.stopActiveSession(), { ok: true, activeSessionId: null })
  assert.equal(f.runtime.readSnapshot().activeSession, null)
  assert.deepEqual(await f.runtime.stopActiveSession(), { ok: true, activeSessionId: null }, "nothing running is nothing to stop")
})

test("#199: a stop the host did not confirm is an error the route turns into a refusal", async () => {
  const f = runtimeFixture("error")
  await f.request({ type: "list_apps" })
  await f.request({ type: "begin_session", appId: f.appId, windowId: "window-1", grantId: "grant-199" })
  await assert.rejects(f.runtime.stopActiveSession(), /computer_use_stop_failed/u)
  assert.equal(f.runtime.readSnapshot().activeSession?.id, "session-199", "the session is still live")
})

test("#199: the PiP says 'stopped' and clears the screenshot only on a confirmed stop", () => {
  const page = readFileSync(path.join(ROOT, "app/studio/computer-use-pip/page.tsx"), "utf8").replace(/\r\n/gu, "\n")
  const stop = page.slice(page.indexOf("async function stop()"), page.indexOf("return (\n    <main"))
  assert.ok(stop.includes("requestComputerUsePipStop()"), stop)
  assert.equal(/\.catch\(\(\) => undefined\)/u.test(stop), false, "an ignored answer is not a stop")
  const confirmed = stop.slice(stop.indexOf('if (outcome === "stopped") {'), stop.indexOf("return\n    }"))
  assert.ok(confirmed.includes("setPreview(null)") && confirmed.includes('studioT("studio.computerUsePip.stopped")'), confirmed)
  const failed = stop.slice(stop.indexOf("return\n    }"))
  assert.equal(failed.includes("setPreview(null)"), false, "a failed stop keeps the screenshot")
  assert.ok(failed.includes('studioT("studio.computerUse.stopFailed")'), failed)
})
