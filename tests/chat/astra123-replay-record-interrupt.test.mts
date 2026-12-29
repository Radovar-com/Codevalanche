import assert from "node:assert/strict"
import { spawn, execFileSync, type ChildProcess } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test, { before } from "node:test"
import { prepareEngine, readBank, verifyBank } from "../../scripts/astra123/replay-bank.mts"
import { recordedRunState } from "../_helpers/recordedRunStates.mts"

// The first build of the engine program takes minutes; the waits below measure the recorder.
before(prepareEngine)

async function until(check: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed_out:${description}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
function terminate(child: ChildProcess | undefined): void {
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
}
function fixture(directory: string, truncated: boolean): { ready: string; signals: string; pid: string } {
  const ready = path.join(directory, "ready")
  const signals = path.join(directory, "signals")
  const pid = path.join(directory, "pid")
  const cli = path.join(directory, "codex")
  writeFileSync(cli, `#!${process.execPath}
import {writeFileSync} from 'node:fs';
if(process.argv.includes('--version')) { console.log('codex-cli 1.2.3');process.exit(0) }
writeFileSync(${JSON.stringify(pid)},String(process.pid));
let signals=0;
process.on('SIGINT',()=>{writeFileSync(${JSON.stringify(signals)},String(++signals));if(signals===1)setTimeout(()=>process.exit(0),250)});
process.stdout.write(JSON.stringify({type:'item.started',item:{id:'command-private',type:'command_execution',command:'PRIVATE FILE CONTENT person@example.test',status:'in_progress'}})+'\\n');
${truncated ? "process.stdout.write('{\\\"type\\\":\\\"item.updated\\\",\\\"private\\\":\\\"sk-secret-truncated');" : ""}
writeFileSync(${JSON.stringify(ready)},'ready');
setInterval(()=>{},1000);
`)
  chmodSync(cli, 0o700)
  return { ready, signals, pid }
}
function cleanup(directory: string, child: ChildProcess | undefined, pid: string): void {
  terminate(child)
  if (existsSync(pid)) {
    const value = Number(readFileSync(pid, "utf8"))
    try { process.kill(value, "SIGKILL") } catch { /* The owned fake CLI already exited. */ }
  }
  rmSync(directory, { recursive: true, force: true })
}
async function assertStopped(bank: string): Promise<void> {
  assert.ok(existsSync(path.join(bank, "manifest.json")), "the interrupted recorder appends a complete bank entry")
  const conversations = readBank(bank)
  assert.equal(conversations.length, 1)
  assert.ok(conversations[0].scenarios.includes("stop"))
  assert.equal(recordedRunState(conversations[0].events).status, "cancelled")
  assert.equal(conversations[0].nativeFrames.length, 1, "the complete native frame survives")
  assert.doesNotMatch(JSON.stringify(conversations), /PRIVATE FILE CONTENT|person@example|sk-secret-truncated/u)
  assert.equal((await verifyBank(bank)).conversations, 1)
}

test("Astra123 recorder saves complete frames when SIGINT targets the parent during an incomplete frame", { skip: process.platform === "win32" }, async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "astra123-interrupt-parent-"))
  const state = fixture(directory, true)
  let child: ChildProcess | undefined
  try {
    const bank = path.join(directory, "bank")
    // The test recorder has no controlling terminal; the recorder itself never detaches its CLI.
    child = spawn(process.execPath, ["scripts/astra123/record.mts", "--provider", "codex", "--prompt", "PRIVATE", "--bank", bank], { detached: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PATH: directory + path.delimiter + process.env.PATH } })
    child.stdout?.resume()
    child.stderr?.resume()
    await until(() => existsSync(state.ready), "fake_cli_ready")
    child.kill("SIGINT")
    await until(() => child!.exitCode !== null || child!.signalCode !== null, "recorder_exit")
    await assertStopped(bank)
    assert.equal(child.exitCode, 0)
    assert.equal(readFileSync(state.signals, "utf8"), "1", "a direct parent signal is forwarded once")
    assert.throws(() => process.kill(Number(readFileSync(state.pid, "utf8")), 0), { code: "ESRCH" }, "the fake CLI is reaped rather than orphaned")
  } finally { cleanup(directory, child, state.pid) }
})

test("Astra123 terminal Ctrl+C saves the stopped conversation without signalling the CLI twice", { skip: process.platform !== "linux" }, async () => {
  // util-linux script supplies a real foreground PTY; no process is detached or regrouped by the recorder.
  execFileSync("script", ["--version"], { stdio: "ignore" })
  const directory = mkdtempSync(path.join(tmpdir(), "astra123-interrupt-terminal-"))
  const state = fixture(directory, false)
  let child: ChildProcess | undefined
  try {
    const bank = path.join(directory, "bank")
    const quote = (value: string) => "'" + value.replace(/'/gu, "'\\''") + "'"
    const command = [process.execPath, "scripts/astra123/record.mts", "--provider", "codex", "--prompt", "PRIVATE", "--bank", bank].map(quote).join(" ")
    child = spawn("script", ["-qefc", command, "/dev/null"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PATH: directory + path.delimiter + process.env.PATH } })
    child.stdout?.resume()
    child.stderr?.resume()
    await until(() => existsSync(state.ready), "pty_fake_cli_ready")
    child.stdin!.write("\x03")
    await until(() => child!.exitCode !== null || child!.signalCode !== null, "pty_recorder_exit")
    await assertStopped(bank)
    assert.equal(readFileSync(state.signals, "utf8"), "1", "the terminal delivered SIGINT; the recorder must not deliver a duplicate")
    assert.throws(() => process.kill(Number(readFileSync(state.pid, "utf8")), 0), { code: "ESRCH" }, "the fake CLI is reaped rather than orphaned")
  } finally { cleanup(directory, child, state.pid) }
})

test("Astra123 terminal Ctrl+C does not duplicate SIGINT when all recorder stdio is redirected", { skip: process.platform !== "linux" }, async () => {
  execFileSync("script", ["--version"], { stdio: "ignore" })
  const directory = mkdtempSync(path.join(tmpdir(), "astra123-interrupt-redirected-"))
  const state = fixture(directory, false)
  let child: ChildProcess | undefined
  try {
    const bank = path.join(directory, "bank")
    const quote = (value: string) => "'" + value.replace(/'/gu, "'\\''") + "'"
    const command = [process.execPath, "scripts/astra123/record.mts", "--provider", "codex", "--prompt", "PRIVATE", "--bank", bank].map(quote).join(" ") + " < /dev/null > " + quote(path.join(directory, "receipt")) + " 2> " + quote(path.join(directory, "diagnostics"))
    child = spawn("script", ["-qefc", command, "/dev/null"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PATH: directory + path.delimiter + process.env.PATH } })
    child.stdout?.resume()
    child.stderr?.resume()
    await until(() => existsSync(state.ready), "redirected_fake_cli_ready")
    child.stdin!.write("\x03")
    await until(() => child!.exitCode !== null || child!.signalCode !== null, "redirected_recorder_exit")
    await assertStopped(bank)
    assert.equal(readFileSync(state.signals, "utf8"), "1", "the controlling terminal already delivered SIGINT to the CLI")
    assert.throws(() => process.kill(Number(readFileSync(state.pid, "utf8")), 0), { code: "ESRCH" })
  } finally { cleanup(directory, child, state.pid) }
})
