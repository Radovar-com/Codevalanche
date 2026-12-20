import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import test from "node:test"

import { terminateCodevalancheDesktopCodexCliAppServerTree } from "../../lib/desktop/codevalancheDesktopCodexCliProcessTree.ts"
import { createDefaultClaudeCliSpawn, terminateClaudeCliChildProcessTree } from "../../compat/motor-node/retained-claude/lib/desktop/claudeCliRunHelpers.ts"

const isWindows = process.platform === "win32"

// Signal delivery is not proof of exit. These controlled OS-boundary probes
// run the production terminator on Windows too; real Unix acceptance follows
// below and must run on a Unix host before release.
test("Unix Stop waits until the owned process group is observed absent", async (t) => {
  const signals: Array<[number, NodeJS.Signals | number | undefined]> = []
  let probes = 0
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    signals.push([pid, signal])
    if (signal === 0 && ++probes === 3) throw Object.assign(new Error("gone"), { code: "ESRCH" })
    return true
  })
  assert.equal(await terminateCodevalancheDesktopCodexCliAppServerTree({ env: {}, pid: 43214, platform: "linux" }), true)
  assert.equal(probes, 3, "success must wait for observed group exit, including descendants after root exit")
  assert.ok(signals.every(([pid]) => pid === -43214), "only the owned group may be signalled")
})

test("Unix Stop treats an already absent group as closed", async (t) => {
  t.mock.method(process, "kill", () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }) })
  assert.equal(await terminateCodevalancheDesktopCodexCliAppServerTree({ env: {}, pid: 43214, platform: "darwin" }), true)
})

test("Unix Stop does not report an inaccessible group as closed", async (t) => {
  t.mock.method(process, "kill", () => { throw Object.assign(new Error("denied"), { code: "EPERM" }) })
  assert.equal(await terminateCodevalancheDesktopCodexCliAppServerTree({ env: {}, pid: 43214, platform: "linux" }), false)
})

test("Stop refuses invalid PIDs without signalling the current process group", async (t) => {
  let calls = 0
  t.mock.method(process, "kill", () => { calls++; return true })
  for (const pid of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(await terminateCodevalancheDesktopCodexCliAppServerTree({ env: {}, pid, platform: "linux" }), false)
  }
  assert.equal(calls, 0)
})

test("Unix Stop refuses to claim success when a signalled group survives", async (t) => {
  t.mock.method(process, "kill", () => true)
  assert.equal(await terminateCodevalancheDesktopCodexCliAppServerTree({ env: {}, pid: 43214, platform: "darwin" }), false)
})

test("Unix Stop deadline remains bounded when the wall clock stops", async (t) => {
  const started = performance.now()
  t.mock.method(Date, "now", () => 0)
  t.mock.method(process, "kill", (_pid: number, signal?: NodeJS.Signals | number) => {
    if (signal === 0 && performance.now() - started > 2_300) throw Object.assign(new Error("late exit"), { code: "ESRCH" })
    return true
  })
  assert.equal(await terminateCodevalancheDesktopCodexCliAppServerTree({ env: {}, pid: 43214, platform: "linux" }), false,
    "an exit after the monotonic deadline must not count as timely confirmed Stop")
})

test("Claude Unix cancellation uses the default group terminator before direct fallback", async (t) => {
  const signals: Array<NodeJS.Signals | number | undefined> = []
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    assert.equal(pid, -43214)
    signals.push(signal)
    if (signal === 0) throw Object.assign(new Error("gone"), { code: "ESRCH" })
    return true
  })
  let directKills = 0
  assert.equal(await terminateClaudeCliChildProcessTree({ pid: 43214, kill: () => { directKills++; return true } }, { platform: "linux" }), true)
  assert.deepEqual(signals, ["SIGKILL", 0])
  assert.equal(directKills, 0)
})

for (const provider of ["Codex", "Claude"] as const) {
  test(`${provider} real Unix Stop removes a live root and its descendant`, { skip: isWindows }, async () => {
    const script = "const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});process.stdout.write(c.pid+'\\n');setInterval(()=>{},1000)"
    const child = provider === "Claude"
      ? createDefaultClaudeCliSpawn()(process.execPath, ["-e", script], { cwd: process.cwd(), env: {}, stdin: "", keepStdinOpen: true })
      : spawn(process.execPath, ["-e", script], { detached: true, stdio: ["pipe", "pipe", "pipe"] })
    const pid = child.pid!
    const descendant = await new Promise<number>((resolve, reject) => {
      let output = ""
      child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); if (output.includes("\n")) resolve(Number(output.split("\n")[0])) })
      child.once!("exit", () => reject(new Error("root exited before reporting descendant")))
    })
    try {
      assert.ok(processExists(pid) && processExists(descendant))
      const closed = provider === "Claude"
        ? await terminateClaudeCliChildProcessTree(child)
        : await terminateCodevalancheDesktopCodexCliAppServerTree({ env: {}, pid, platform: process.platform })
      assert.equal(closed, true)
      await waitUntil(() => !processExists(pid) && !processExists(descendant), "Unix root and descendant exit")
    } finally { for (const target of [descendant, pid]) try { process.kill(target, "SIGKILL") } catch {} }
  })
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function waitUntil(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.fail(`${label} did not happen within ${timeoutMs} ms`)
}

test("a root process that already exited is a terminated tree, not a cleanup failure", { skip: !isWindows }, async () => {
  // run_407 (2026-09-11): the CLI printed its terminal error and exited on its
  // own; taskkill then answered "not found" and the whole turn was reported as
  // claude_cli_process_tree_termination_failed instead of the CLI's reason.
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore", windowsHide: true })
  const pid = child.pid
  assert.ok(typeof pid === "number" && pid > 0)
  await new Promise<void>((resolve) => child.once("exit", () => resolve()))
  await waitUntil(() => !processExists(pid), "the exited child disappearing from the process table")

  const terminated = await terminateCodevalancheDesktopCodexCliAppServerTree({ env: {}, pid, platform: "win32" })
  assert.equal(terminated, true, "an already-gone root must count as terminated")
})

test("a live tree is terminated, root and descendant, and reported as such", { skip: !isWindows }, async () => {
  const script = [
    "const { spawn } = require('node:child_process');",
    "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });",
    "process.stdout.write(String(grandchild.pid) + '\\n');",
    "setInterval(() => {}, 1000);",
  ].join(" ")
  const worker = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
  const workerPid = worker.pid
  assert.ok(typeof workerPid === "number" && workerPid > 0)
  const grandchildPid = await new Promise<number>((resolve, reject) => {
    let buffer = ""
    worker.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8")
      const line = buffer.split("\n")[0]
      if (line && buffer.includes("\n")) resolve(Number(line.trim()))
    })
    worker.once("exit", () => reject(new Error("worker exited before announcing its grandchild")))
  })
  try {
    assert.ok(processExists(workerPid) && processExists(grandchildPid), "fixture tree must be alive before termination")
    const terminated = await terminateCodevalancheDesktopCodexCliAppServerTree({ env: {}, pid: workerPid, platform: "win32" })
    assert.equal(terminated, true)
    await waitUntil(() => !processExists(workerPid) && !processExists(grandchildPid), "root and descendant both leaving the process table")
  } finally {
    for (const pid of [grandchildPid, workerPid]) {
      try { process.kill(pid, "SIGKILL") } catch { /* already gone */ }
    }
  }
})
