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
 *
 * The runtime's side of that answer is Rust: desktop/domains/api/tests/
 * computer_use_lifetime.rs and computer_use_guards.rs.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import { requestComputerUsePipStop } from "../../app/studio/computer-use-pip/computerUsePipPolling.ts"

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
