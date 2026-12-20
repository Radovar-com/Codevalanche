import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { readCodevalancheDesktopUsageSnapshot, writeCodevalancheDesktopProviderUsage } from "../../lib/desktop/codevalancheDesktopUsageStore.ts"

const storeModule = new URL("../../lib/desktop/codevalancheDesktopUsageStore.ts", import.meta.url).href
const worker = String.raw`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const [store, root, mode, label, moduleUrl] = process.argv.slice(2);
const original = {read:fs.readFileSync, write:fs.writeFileSync, mkdir:fs.mkdirSync, open:fs.openSync};
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);
const signal = name => original.write(root+'/'+name, 'ready');
const until = name => {const deadline=Date.now()+8000; while(!fs.existsSync(root+'/'+name)){if(Date.now()>deadline)throw new Error('barrier_timeout:'+name);pause();}};
let gated=false;
const gate=()=>{if(gated)return;gated=true;signal('reached-'+label);until('release-'+label);};
if(mode==='collision') {
  fs.readFileSync = function(file,...args){const value=original.read(file,...args);if(String(file)===store)gate();return value;};
  // The second writer reaches either the old unlocked read, or the new
  // lock acquisition. Release both gates only after that exact boundary.
  fs.mkdirSync = function(file,...args){if(label==='b'&&String(file)===store+'.lock')gate();return original.mkdir(file,...args);};
  fs.openSync = function(file,...args){if(label==='b'&&String(file)===store+'.lock')gate();return original.open(file,...args);};
}
if(mode==='stale-recovery') {
  let lockReads=0;
  fs.readFileSync=function(file,...args){
    const value=original.read(file,...args);
    if(label==='a'&&String(file)===store+'.lock'&&++lockReads===2){signal('stale-checked-a');until('release-a');}
    if(label==='b'&&String(file)===store){signal('reached-b');until('release-b');}
    return value;
  };
}
const temporaryFds=new Set();
if(mode==='crash') {
  fs.openSync=function(file,...args){const fd=original.open(file,...args);if(String(file).startsWith(store+'.tmp.'))temporaryFds.add(fd);return fd;};
  fs.writeFileSync=function(file,data,...args){
    if(String(file)===store||temporaryFds.has(file)){
      original.write(file,String(data).slice(0,13),...args);signal('partial');until('never-release');return;
    }
    return original.write(file,data,...args);
  };
}
if(mode==='read-failure') fs.readFileSync=function(file,...args){if(String(file)===store){const error=new Error('synthetic EACCES');error.code='EACCES';throw error;}return original.read(file,...args);};
syncBuiltinESMExports();
const {writeCodevalancheDesktopProviderUsage}=await import(moduleUrl);
signal('ready-'+label);until('go-'+label);
writeCodevalancheDesktopProviderUsage(label,{lastTurnInputTokens:label==='a'?11:22,connectionId:'connection-'+label,credentialFingerprint:'fingerprint-'+label},{CODEVALANCHE_DESKTOP_USAGE_STORE_PATH:store});
signal('done-'+label);
`

function fixture(t: { after(fn: () => unknown): void }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-usage-atomic-"))
  const file = path.join(root, "usage.json"), script = path.join(root, "writer.mjs")
  writeFileSync(file, '{"baseline":{"providerId":"baseline","lastTurnInputTokens":7}}\n')
  writeFileSync(script, worker)
  const children: ChildProcess[] = []
  t.after(async () => {
    await Promise.all(children.map(child => {
      if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
      const stopped = new Promise<void>(resolve => child.once("exit", () => resolve()))
      child.kill()
      return stopped
    }))
    rmSync(root, { recursive: true, force: true })
  })
  const start = (mode: string, label: string) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", script, file, root, mode, label, storeModule], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    children.push(child)
    return child
  }
  const signal = (name: string) => writeFileSync(path.join(root, name), "go")
  const waitForAny = async (names: string[]) => {
    const deadline = Date.now() + 10_000
    while (!names.some(name => existsSync(path.join(root, name)))) {
      if (Date.now() > deadline) throw new Error("fixture_barrier_timeout:" + names.join(","))
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    return names.find(name => existsSync(path.join(root, name)))!
  }
  const waitFor = async (name: string) => { await waitForAny([name]) }
  const exited = (child: ChildProcess) => child.exitCode !== null ? Promise.resolve() : new Promise<void>(resolve => child.once("exit", () => resolve()))
  return { root, file, start, signal, waitFor, waitForAny, exited, env: { CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: file } }
}

test("two telemetry contenders never reap a dead-owner lock or delete a replacement live owner", async t => {
  const f = fixture(t), before = readFileSync(f.file, "utf8"), lock = f.file + ".lock"
  assert.throws(() => process.kill(99_999_999, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === "ESRCH")
  const deadToken = "99999999:1:dead-fixture-owner"
  writeFileSync(lock, deadToken)
  const a = f.start("stale-recovery", "a"), b = f.start("stale-recovery", "b")
  await Promise.all([f.waitFor("ready-a"), f.waitFor("ready-b")])
  f.signal("go-a")
  const first = await f.waitForAny(["stale-checked-a", "done-a"])
  f.signal("go-b")
  if (first === "stale-checked-a") {
    // Old behavior: A has judged the dead token; B now owns the replacement.
    await f.waitFor("reached-b")
    assert.ok(readFileSync(lock, "utf8").startsWith(`${b.pid}:`))
    f.signal("release-a")
    await f.waitFor("done-a")
    f.signal("release-b")
  }
  await Promise.all([f.exited(a), f.exited(b)])
  assert.equal(a.exitCode, 0); assert.equal(b.exitCode, 0)
  assert.equal(readFileSync(f.file, "utf8"), before, "uncertain lock recovery must not admit concurrent telemetry writes")
  assert.equal(readFileSync(lock, "utf8"), deadToken)
})

test("two synchronized processes preserve both provider and connection writes", async t => {
  const f = fixture(t), a = f.start("collision", "a"), b = f.start("collision", "b")
  await Promise.all([f.waitFor("ready-a"), f.waitFor("ready-b")])
  f.signal("go-a"); await f.waitFor("reached-a")
  f.signal("go-b"); await f.waitFor("reached-b")
  f.signal("release-a"); f.signal("release-b")
  await Promise.all([f.exited(a), f.exited(b)])
  assert.equal(a.exitCode, 0); assert.equal(b.exitCode, 0)
  const result = readCodevalancheDesktopUsageSnapshot(f.env)
  assert.equal(result.a?.lastTurnInputTokens, 11)
  assert.equal(result.b?.lastTurnInputTokens, 22)
  assert.equal(result["a@connection-a"]?.credentialFingerprint, "fingerprint-a")
  assert.equal(result["b@connection-b"]?.credentialFingerprint, "fingerprint-b")
  assert.equal(result.baseline?.lastTurnInputTokens, 7)
})

test("a partial write and writer crash never expose or replace the committed JSON", async t => {
  const f = fixture(t), before = readFileSync(f.file, "utf8"), child = f.start("crash", "a")
  await f.waitFor("ready-a"); f.signal("go-a"); await f.waitFor("partial")
  const during = readFileSync(f.file, "utf8")
  child.kill(); await f.exited(child)
  assert.doesNotThrow(() => JSON.parse(during), "reader must see one complete committed snapshot")
  assert.equal(during, before)
  assert.equal(readFileSync(f.file, "utf8"), before)
  writeCodevalancheDesktopProviderUsage("skipped", { lastTurnInputTokens: 33 }, f.env)
  assert.equal(readFileSync(f.file, "utf8"), before, "dead-owner lock remains fenced until explicitly recovered")
  assert.ok(existsSync(f.file + ".lock"))
  // Fixture owns the directory and both workers have exited: explicit safe
  // recovery is demonstrated separately, not promised by the telemetry writer.
  rmSync(f.file + ".lock")
  writeCodevalancheDesktopProviderUsage("recovered", { lastTurnInputTokens: 33 }, f.env)
  const recovered = readCodevalancheDesktopUsageSnapshot(f.env)
  assert.equal(recovered.baseline?.lastTurnInputTokens, 7)
  assert.equal(recovered.recovered?.lastTurnInputTokens, 33, "explicit fixture recovery preserves committed data")
})

test("failed read skips telemetry without replacing the prior document", async t => {
  const f = fixture(t), before = readFileSync(f.file, "utf8"), child = f.start("read-failure", "a")
  await f.waitFor("ready-a"); f.signal("go-a"); await f.exited(child)
  assert.equal(child.exitCode, 0, "telemetry failure cannot fail its caller")
  assert.equal(readFileSync(f.file, "utf8"), before)
})

test("corrupt or unknown usage documents remain byte-identical after telemetry", t => {
  const f = fixture(t)
  for (const raw of ['{broken', 'null', '[]', '{"format":"future-store/2","rows":[]}', '{"codex":{"futurePolicy":true}}', '{"codex":{"lastTurnInputTokens":"invalid"}}']) {
    writeFileSync(f.file, raw)
    assert.doesNotThrow(() => writeCodevalancheDesktopProviderUsage("codex", { lastTurnInputTokens: 10 }, f.env))
    assert.equal(readFileSync(f.file, "utf8"), raw)
  }
})

test("aged live and unknown owner locks skip bounded telemetry without takeover", async t => {
  const f = fixture(t), before = readFileSync(f.file, "utf8"), lock = f.file + ".lock"
  const liveOwner = f.start("read-failure", "holder")
  await f.waitFor("ready-holder")
  for (const token of [String(liveOwner.pid) + ":1:live-owner", "unrecognized-owner"]) {
    writeFileSync(lock, token)
    utimesSync(lock, new Date(0), new Date(0))
    const started = performance.now()
    assert.doesNotThrow(() => writeCodevalancheDesktopProviderUsage("codex", { lastTurnInputTokens: 42 }, f.env))
    assert.ok(performance.now() - started < 1000, "telemetry lock contention must be bounded")
    assert.equal(readFileSync(lock, "utf8"), token)
    assert.equal(readFileSync(f.file, "utf8"), before)
    rmSync(lock)
  }
  liveOwner.kill(); await f.exited(liveOwner)
})

test("legacy provider spelling and inactive connection usage survive an unrelated atomic write", t => {
  const f = fixture(t)
  writeFileSync(f.file, JSON.stringify({
    "codevalanche-local": { providerId: "codevalanche-local", fiveHourStatus: "allowed" },
    codex: { providerId: "codex", connectionId: "active", credentialFingerprint: "active-fp", fiveHourStatus: "allowed" },
  }))
  writeCodevalancheDesktopProviderUsage("codex", { connectionId: "other", credentialFingerprint: "other-fp", fiveHourStatus: "rejected" }, f.env, { connectionRowOnly: true })
  const result = readCodevalancheDesktopUsageSnapshot(f.env)
  assert.equal(result["creator-local"]?.fiveHourStatus, "allowed")
  assert.equal(result.codex?.credentialFingerprint, "active-fp")
  assert.equal(result.codex?.fiveHourStatus, "allowed")
  assert.equal(result["codex@other"]?.credentialFingerprint, "other-fp")
  assert.equal(result["codex@other"]?.fiveHourStatus, "rejected")
})
