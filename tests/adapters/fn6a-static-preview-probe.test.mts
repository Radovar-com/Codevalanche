/**
 * Grades the real `codevalanche-static-preview-probe` binary of
 * desktop/native/rust/codevalanche-static-preview (built with its opt-in
 * `probe-cli` feature): it is started on a synthetic folder, its ready line is
 * read, real HTTP requests are sent to it, and it must stop when stdin gets a line.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { gradeObservation, prepareRustSatellite, startSatelliteProcess } from "../helpers/rustSatelliteHarness.mts"

const satellite = "static-preview"
const executable = (await prepareRustSatellite(satellite))["codevalanche-static-preview-probe"]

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

test("the probe serves the synthetic folder, refuses what is not in it, and stops on a stdin line", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "static-preview-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(path.join(root, "index.html"), "PUBLIC_PAGE")
  const child = startSatelliteProcess(executable, [root, "0", "launch-1"], { stdin: "pipe" })
  t.after(() => { if (child.child.exitCode === null) child.stop() })
  const ready = await child.observeStdoutTextLine("static preview", 30_000)
  const { port } = gradeObservation<{ port: number }>(satellite, "ready", ready, "preview ready URL")
  const page = await get(port, "/")
  assert.equal(page.status, 200)
  assert.equal(page.body, "PUBLIC_PAGE")
  assert.equal((await get(port, "/missing.html")).status, 404)
  const escape = await get(port, "/..%2f..%2fsecret")
  assert.ok([400, 403, 404].includes(escape.status), `path escape answered ${escape.status}`)
  child.write("stop\n")
  assert.equal(await child.waitForExit("preview stop", 10_000), 0)
})

test("the probe without a folder argument exits with an error", () => {
  const result = spawnSync(executable, [], { encoding: "utf8", windowsHide: true, timeout: 30_000 })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /missing synthetic root/)
})
