import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { readEngineHostFailureEnvelope, readEngineHostIdentity } from "../helpers/satelliteContracts/engineHost.ts"
import { BACKING_SCRIPT, HOST_EXE, freePort, makeRunRoot, readEvents, sleep, waitFor } from "../_helpers/localEngineRepair/engineControlHarness.mts"

test("P4/P7 direct host cancellation ends with the typed envelope and never restarts the backing PID", { timeout: 120000 }, async () => {
  const root = makeRunRoot("cancel-envelope")
  const events = path.join(root, "events.jsonl")
  const port = await freePort()
  const args = [BACKING_SCRIPT, "--events-file", events, "--port", "{port}", "--model", "cancel-envelope:1b"]
  const child = spawn(HOST_EXE, ["--dialect", "codevalanche-native", "--port", String(port), "--engine-name", "fake-engine", "--engine-version", "0.0.0",
    "--spawn-engine-exe", process.execPath, ...args.flatMap((arg) => ["--spawn-engine-arg", arg])], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root,
      CODEVALANCHE_DESKTOP_USER_DATA_DIR: root, CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(root, "usage.json"),
      CODEVALANCHE_WORKSPACE_ROOT: path.join(root, "workspace") },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  })
  let output = ""
  let diagnostics = ""
  child.stdout!.on("data", (data: Buffer) => { output += data.toString() })
  child.stderr!.on("data", (data: Buffer) => { diagnostics += data.toString() })
  const startup = await waitFor(() => output.includes("\n") && JSON.parse(output.split("\n")[0]!), 15000)
  assert.ok(startup, diagnostics)
  assert.ok(readEngineHostIdentity(startup), "the real product identity reader must accept startup")
  const headers = { authorization: `Bearer ${startup.authToken}`, "content-type": "application/json" }
  const get = async (route: string) => (await fetch(`http://127.0.0.1:${port}${route}`, { headers })).json()
  try {
    const before = await get("/backing")
    assert.ok(Number.isInteger(before.pid))
    for (let rep = 0; rep < 20; rep++) {
      const id = `cancel-envelope-${rep}`
      const mark = readEvents(events).length
      const response = await fetch(`http://127.0.0.1:${port}/api/chat`, { method: "POST", headers, body: JSON.stringify({
        model: "cancel-envelope:1b", requestId: id, codevalancheProtocolVersion: 1, stream: true,
        messages: [{ role: "user", content: "PREFILL_MS_8000 TOKENS_2" }],
      }) })
      assert.equal(response.status, 200)
      const body = response.text()
      assert.ok(await waitFor(() => readEvents(events).slice(mark).some((event) => event.event === "request"), 5000))
      await sleep(100)
      const sent = Date.now()
      const ack = await fetch(`http://127.0.0.1:${port}/cancel`, { method: "POST", headers, body: JSON.stringify({ requestId: id }) })
      assert.equal(ack.status, 200)
      const text = await Promise.race([body, sleep(2000).then(() => { throw Error(`cancellation did not finish: ${diagnostics.slice(-1000)}`) })])
      assert.ok(Date.now() - sent < 2000)
      const frames = text.split(/\r?\n/).filter((line) => line.startsWith("data: ")).map((line) => line.slice(6))
      const documents = frames.filter((line) => line !== "[DONE]").map((line) => JSON.parse(line))
      const terminal = documents.find((document) => document.error)
      assert.equal(readEngineHostFailureEnvelope(terminal)?.error, "request_cancelled", text)
      assert.equal(terminal.codevalancheGeneration?.finish, "cancelled", JSON.stringify(terminal))
      assert.equal((await get("/backing")).pid, before.pid, "Stop must not respawn the model")
      assert.ok(!text.includes("backing_engine_stream_ended_without_done"))
    }
    assert.ok(diagnostics.includes("shutdown=Ok(())"), "host diagnostics must confirm upstream shutdown")
  } finally {
    try { await fetch(`http://127.0.0.1:${port}/shutdown`, { method: "POST", headers, body: "{}" }) } catch {}
    if (child.exitCode === null) await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { child.kill(); resolve() }, 5000)
      child.once("exit", () => { clearTimeout(timer); resolve() })
    })
    fs.rmSync(root, { recursive: true, force: true })
  }
})
