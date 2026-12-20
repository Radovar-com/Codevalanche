/**
 * Grades the two real probe binaries of desktop/native/rust/codevalanche-conversations
 * (crate codevalanche-conversations): `fn4-import-probe` (imports a ChatGPT
 * export through the native import service) and `fn4-voice-engine-probe` (the
 * owned stand-in speech engine). Both are built and run; exit codes, output
 * and HTTP answers are checked, for good and for wrong input.
 */
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { request } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { getEnvironment } from "../../lib/config/environment.ts"
import { gradeObservation, observeResponseJson, satelliteFetch, prepareRustSatellite, startSatelliteProcess } from "../helpers/rustSatelliteHarness.mts"

const satellite = "conversations"
const binaries = await prepareRustSatellite(satellite)
const importProbe = binaries["fn4-import-probe"]
const voiceProbe = binaries["fn4-voice-engine-probe"]

const exportRows = [
  {
    id: "one",
    title: "Hello",
    mapping: {
      u: { parent: null, message: { id: "u", author: { role: "user" }, create_time: 1767225600, content: { content_type: "text", parts: ["hello"] } } },
      a: { parent: "u", message: { id: "a", author: { role: "assistant" }, create_time: 1767225601, content: { content_type: "text", parts: ["hi there"] } } },
    },
    current_node: "a",
  },
]

function fixtureRoot(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "fn4-probe-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function runImport(root: string, input: unknown, env: Record<string, string> = { FN4_TEST_ROOT: root }) {
  return spawnSync(importProbe, [], { input: JSON.stringify(input), encoding: "utf8", windowsHide: true, timeout: 120_000, env: { ...getEnvironment(), ...env } })
}

test("import probe imports a one-conversation export and reports its counts", async (t) => {
  const root = fixtureRoot(t)
  const file = path.join(root, "conversations.json")
  writeFileSync(file, JSON.stringify(exportRows))
  const profile = path.join(root, "profile")
  mkdirSync(profile)
  const child = startSatelliteProcess(importProbe, [], { stdin: "pipe", extraEnv: { FN4_TEST_ROOT: root } })
  child.write(JSON.stringify({ file, profile }))
  child.closeStdin()
  const observation = await child.observeStdoutJsonLine("conversation import", 120_000)
  assert.equal(await child.waitForExit("conversation import", 120_000), 0, child.log())
  const report = JSON.parse(child.stdoutText())
  assert.deepEqual(gradeObservation(satellite, "importReport", observation, "import counts"), {
    conversations: report.conversations, messages: report.messages, sourceBytes: report.sourceBytes,
  })
  assert.equal(report.conversations, 1)
  assert.equal(report.messages, 2)
  assert.equal(report.sourceBytes, Buffer.byteLength(JSON.stringify(exportRows)))
})

test("import probe refuses an input file outside FN4_TEST_ROOT", (t) => {
  const root = fixtureRoot(t)
  const outside = fixtureRoot(t)
  const file = path.join(outside, "conversations.json")
  writeFileSync(file, JSON.stringify(exportRows))
  const profile = path.join(root, "profile")
  mkdirSync(profile)
  const result = runImport(root, { file, profile })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Probe input must remain inside FN4_TEST_ROOT/)
  assert.equal(result.stdout, "")
})

test("import probe fails on a file that is not a conversations export", (t) => {
  const root = fixtureRoot(t)
  const file = path.join(root, "notes.txt")
  writeFileSync(file, "nope")
  const profile = path.join(root, "profile")
  mkdirSync(profile)
  const result = runImport(root, { file, profile })
  assert.notEqual(result.status, 0)
  assert.equal(result.stdout, "")
})

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
    server.on("error", reject)
  })
}

function get(port: number, requestPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: requestPath, method: "GET", timeout: 5000 }, (res) => {
      let body = ""
      res.on("data", (chunk) => (body += chunk))
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on("error", reject)
    req.end()
  })
}

test("voice probe answers on its request path with 200 and anything else with 404", async (t) => {
  const root = fixtureRoot(t)
  const model = path.join(root, "model.txt")
  writeFileSync(model, "ok")
  const port = await freePort()
  const child = spawn(voiceProbe, ["--model", model, "--port", String(port), "--request-path", "/v1/audio"], { windowsHide: true, stdio: "ignore" })
  t.after(() => child.kill())
  // The probe prints nothing when it starts listening, so each refused connection is the
  // signal to try again (a refused loopback connect is itself paced by the OS); the wait
  // ends when it answers, when it exits, or at the deadline.
  let exited = false
  child.once("exit", () => { exited = true })
  const deadline = Date.now() + 30_000
  let good: Response | undefined
  while (!good && !exited && Date.now() < deadline) {
    good = await satelliteFetch(`http://127.0.0.1:${port}/v1/audio`, {}, { deadlineMs: 5000 }).catch(error => {
      if (error.cause?.code === "ECONNREFUSED") return undefined
      throw error
    })
  }
  assert.ok(good, "the voice probe never started listening")
  assert.equal(good.status, 200)
  const observation = await observeResponseJson(good, "voice response")
  assert.deepEqual(observation.value, { text: "owned native probe" })
  assert.deepEqual(gradeObservation(satellite, "transcript", observation, "speech result"), observation.value)
  assert.equal((await get(port, "/wrong")).status, 404)
})

test("voice probe with a crash model exits 23 and says why", (t) => {
  const root = fixtureRoot(t)
  const model = path.join(root, "model.txt")
  writeFileSync(model, "crash")
  const result = spawnSync(voiceProbe, ["--model", model, "--port", "1", "--request-path", "/x"], { encoding: "utf8", windowsHide: true, timeout: 30_000 })
  assert.equal(result.status, 23)
  assert.match(result.stderr, /synthetic engine startup failure/)
})
