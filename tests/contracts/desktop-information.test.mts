import assert from "node:assert/strict"
import test from "node:test"
import {
  noticesUnavailable, readNoticesText, readReleaseInformation,
} from "../../lib/desktop/codevalancheDesktopInformation.ts"
import { parseCodevalancheDesktopWhatsNewOnline } from "../../lib/desktop/codevalancheDesktopWhatsNewOnline.ts"
import {
  bootRead200, bootSignal200, history200, history422, history503, online503,
} from "../../lib/generated/contracts/workspace-routes/desktop-information.ts"
import {
  bootReadRequest, bootSignalRequest, onlineRequest,
} from "../../lib/generated/contracts/workspace-routes/desktop-information-routes.ts"

test("history keeps a legacy entry and installed version when a neighbor is invalid", () => {
  const entry = {
    version: "1.1.90", title: "Release", releaseDate: "", dateLabel: "", isEmpty: false,
    sections: [{ title: "Changes", items: [{ text: "end\ud83e", tone: "warning" }] }],
  }
  const old = { ok: true, statusCode: 200, currentVersion: "1.1.90", entries: [entry], error: null }
  assert.equal(history200.safeParse(old).success, true)
  assert.equal(history200.safeParse({ ...old, error: undefined }).success, false)
  const result = readReleaseInformation({ ...old, displayVersion: "1.1.90.4", entries: [
    { ...entry, sections: null }, entry,
  ] })
  assert.equal(result?.displayVersion, "1.1.90.4")
  assert.equal(result?.invalidEntries, 1)
  assert.deepEqual(result?.entries, [entry])
  assert.equal(readReleaseInformation({ ...old, entries: null })?.invalidEntries, null)
  for (const [schema, statusCode, error] of [
    [history422, 422, "release_history_invalid"], [history503, 503, "release_history_unavailable"],
  ] as const) {
    const failed = { ...old, ok: false, statusCode, entries: [], error }
    assert.equal(schema.safeParse(failed).success, true)
    assert.equal(history200.safeParse(failed).success, false)
    assert.equal(schema.safeParse({ ...failed, statusCode: 200 }).success, false)
    assert.equal(readReleaseInformation(failed), null)
  }
})

test("notices keep raw text and recognize only the historical missing-file answer", async () => {
  assert.equal(await readNoticesText(new Response("  x\r\n")), "  x\r\n")
  for (const [status, error, expected] of [
    [404, "third_party_notices_unavailable", true], [404, "other", false],
    [503, "third_party_notices_unavailable", false],
  ] as const) {
    assert.equal(await noticesUnavailable(Response.json({ error }, { status })), expected)
  }
  assert.equal(await noticesUnavailable(new Response("?", { status: 404 })), false)
})

test("notes count Unicode scalars and retain the whole-file fallback", () => {
  const title = "🍂".repeat(onlineRequest.limits.scalars.title)
  const note = (text: string) => ({
    version: "1.1.90.4", copy: { en: { headline: "One", summary: "Two", sections: [{ title: text, body: "Three" }] } },
  })
  assert.equal(parseCodevalancheDesktopWhatsNewOnline({ ok: true, notes: [note(title)] }).length, 1)
  for (const bad of [title + "x", "<tag>", "x\u2066y", "\u0001x"]) {
    assert.deepEqual(parseCodevalancheDesktopWhatsNewOnline({ ok: true, notes: [note(title), note(bad)] }), [])
  }
  assert.equal(online503.safeParse({ ok: false }).success, true)
})

test("boot GET and POST share the address and reject each other's body", () => {
  assert.equal(bootReadRequest.path, bootSignalRequest.path)
  assert.equal(bootReadRequest.method, "GET")
  assert.equal(bootSignalRequest.method, "POST")
  assert.equal(bootSignalRequest.requestBytes, 65536)
  const empty = { ok: true, status: "unavailable", summary: {
    startedAt: null, totalMs: 0, phases: [], slowestPhase: null, degraded: false,
    criticalPath: [], criticalPathMs: 0, slowestCriticalPhase: null, parallelMs: 0,
  } }
  assert.equal(bootRead200.safeParse(empty).success, true)
  assert.equal(bootSignal200.safeParse(empty).success, false)
  for (const outcome of ["marked", "already-marked"]) {
    assert.equal(bootSignal200.safeParse({ ok: true, outcome }).success, true)
    assert.equal(bootRead200.safeParse({ ok: true, outcome }).success, false)
  }
  assert.equal(bootSignal200.safeParse({ ok: true, outcome: "other" }).success, false)
})
