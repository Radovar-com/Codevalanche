/**
 * Grades the real `consent-contract-probe` binary of
 * desktop/native/rust/browser-consent (crate codevalanche-browser-consent):
 * it is built and run, fed one JSON operation per line on stdin, and the JSON
 * line it prints for each is checked, for good and for wrong input.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { gradeObservation, prepareRustSatellite, startSatelliteProcess } from "../helpers/rustSatelliteHarness.mts"

const satellite = "browser-consent"
const executable = (await prepareRustSatellite(satellite))["consent-contract-probe"]

async function settings(operation: unknown) {
  const child = startSatelliteProcess(executable, [], { stdin: "pipe" })
  child.write(JSON.stringify(operation) + "\n")
  child.closeStdin()
  const observation = await child.observeStdoutJsonLine("browser consent settings", 60_000)
  const status = await child.waitForExit("browser consent", 60_000)
  const value = gradeObservation<Record<string, unknown>>(satellite, "settings", observation, "normalized settings")
  assert.deepEqual(JSON.parse(child.stdoutText()), value, "exactly one reply")
  return { status, lines: [value] }
}

function run(operations: readonly unknown[]) {
  const result = spawnSync(executable, [], {
    input: operations.map((operation) => JSON.stringify(operation)).join("\n") + "\n",
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
  })
  return { status: result.status, stderr: result.stderr, lines: result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)) }
}

test("normalize fills every browser setting with its default", async () => {
  const { status, lines } = await settings({ op: "normalize", settings: {} })
  assert.equal(status, 0)
  assert.equal(lines[0].openWebsites, "allow")
  assert.equal(lines[0].downloads, "block")
  assert.deepEqual(lines[0].siteOverrides, [])
})

test("remember stores the decision for the lowercased origin and kind only", async () => {
  const { status, lines } = await settings({ op: "remember", settings: {}, origin: "https://Example.com/x", kind: "downloads", decision: "allow" })
  assert.equal(status, 0)
  assert.deepEqual(lines[0].siteOverrides, [{ origin: "https://example.com", openWebsites: "inherit", downloads: "allow" }])
  assert.equal(lines[0].downloads, "block")
})

test("remember with an unknown kind leaves the settings without an override", async () => {
  const { lines } = await settings({ op: "remember", settings: {}, origin: "https://example.com", kind: "camera", decision: "allow" })
  assert.deepEqual(lines[0].siteOverrides, [])
})

test("route answers GET with an empty request list and POST without a decision with a 400", () => {
  const { status, lines } = run([
    { op: "route", method: "GET", query: [], body: "" },
    { op: "route", method: "POST", query: [], body: "{}" },
  ])
  assert.equal(status, 0)
  assert.equal(lines[0].status, 200)
  assert.deepEqual(lines[0].body, { ok: true, requests: [], cursor: "CURSOR" })
  assert.equal(lines[1].status, 400)
  assert.deepEqual(lines[1].body, { ok: false, error: "request_id_and_decision_required" })
})

test("an unknown operation makes the probe fail instead of answering", () => {
  const { status, stderr, lines } = run([{ op: "bogus" }])
  assert.notEqual(status, 0)
  assert.equal(lines.length, 0)
  assert.match(stderr, /unknown synthetic operation/)
})
