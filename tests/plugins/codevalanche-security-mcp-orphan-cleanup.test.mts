import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { prepareCodevalancheDesktopPluginLaunchArgs } from "../../lib/desktop/plugins/codevalancheDesktopPluginLaunch.ts"
import { createCodevalancheDesktopUserMcpPluginEntry, createDefaultCodevalancheDesktopPluginRegistryDocument, upsertCodevalancheDesktopPluginEntry } from "../../lib/desktop/codevalancheDesktopPluginRegistry.ts"
import { cleanupCodevalancheDesktopOrphanPluginRunFiles } from "../../lib/desktop/plugins/codevalancheDesktopPluginRunFiles.ts"
import { randomUUID } from "node:crypto"

const document = upsertCodevalancheDesktopPluginEntry(createDefaultCodevalancheDesktopPluginRegistryDocument(), createCodevalancheDesktopUserMcpPluginEntry({
  name: "Crash fixture", transport: { type: "http", url: "https://mcp.example.invalid?token=synthetic-orphan-secret", headers: {} },
})!)
const worker = `
import {prepareCodevalancheDesktopPluginLaunchArgs} from './lib/desktop/plugins/codevalancheDesktopPluginLaunch.ts';
const launch=await prepareCodevalancheDesktopPluginLaunchArgs({harness:'claude-code',workspaceId:'crash',tmpDir:process.env.CV_ORPHAN_ROOT,document:JSON.parse(process.env.CV_ORPHAN_DOCUMENT)});
process.stdout.write(JSON.stringify(launch.extraArgs)+'\\n');
// Deliberately leave without the provider's finally/cleanup, like a crashed sidecar.
process.exit(23);
`

test("a crashed owner's plaintext MCP config is reclaimed on the next launch, while live configs survive", { skip: process.platform !== "win32", timeout: 60_000 }, async t => { // a cold worker import on a hosted runner can take longer than 20 s
  const root = await mkdtemp(path.join(os.tmpdir(), "orphan-mcp-"))
  let live: Awaited<ReturnType<typeof prepareCodevalancheDesktopPluginLaunchArgs>> | undefined
  try {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", worker], {
      windowsHide: true, env: { ...process.env, CV_ORPHAN_ROOT: root, CV_ORPHAN_DOCUMENT: JSON.stringify(document) },
    })
    let out = "", err = ""
    child.stdout.on("data", b => { out += b }); child.stderr.on("data", b => { err += b })
    const [exit] = await once(child, "exit")
    assert.equal(exit, 23, err)
    const orphanArgs = JSON.parse(out.trim()) as string[]
    const orphanPath = orphanArgs[orphanArgs.indexOf("--mcp-config") + 1]!
    assert.ok((await readFile(orphanPath, "utf8")).includes("synthetic-orphan-secret"))
    const began = performance.now()
    live = await prepareCodevalancheDesktopPluginLaunchArgs({ harness: "claude-code", workspaceId: "live", document, tmpDir: root })
    const launchMs = performance.now() - began
    const until = Date.now() + 3000
    while ((await readdir(root)).length !== 1 && Date.now() < until) await new Promise(r => setTimeout(r, 20))
    assert.equal((await readdir(root)).length, 1, "the dead owner's directory must be removed")
    const livePath = live.extraArgs[live.extraArgs.indexOf("--mcp-config") + 1]!
    assert.ok((await readFile(livePath, "utf8")).includes("synthetic-orphan-secret"), "the current owner still has its config")
    t.diagnostic(JSON.stringify({ launchMs: Math.round(launchMs), cleanupObservedMs: Math.round(performance.now() - began) }))
  } finally { await live?.cleanup(); await rm(root, { recursive: true, force: true }) }
})

test("orphan collection keeps live, unknown, legacy and redirected directories", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "orphan-mcp-scope-"))
  try {
    const base = path.join(root, "private"), target = path.join(root, "untouched")
    await Promise.all([mkdir(base), mkdir(target)])
    await writeFile(path.join(target, "keep.txt"), "keep")
    const id = randomUUID(), dead = spawn(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true })
    const deadPid = dead.pid!; await once(dead, "exit")
    const orphan = path.join(base, `codevalanche-plugins-${deadPid}-${id}`)
    const liveId = randomUUID(), live = path.join(base, `codevalanche-plugins-${process.pid}-${liveId}`)
    const legacy = path.join(base, `codevalanche-plugins-${randomUUID()}`)
    const unknown = path.join(base, `codevalanche-plugins-${deadPid}-${randomUUID()}`)
    const redirected = path.join(base, `codevalanche-plugins-${deadPid}-${randomUUID()}`)
    await Promise.all([mkdir(orphan), mkdir(live), mkdir(legacy), mkdir(unknown)])
    await writeFile(path.join(orphan, "owner.json"), JSON.stringify({ v: 1, pid: deadPid, id }))
    await writeFile(path.join(live, "owner.json"), JSON.stringify({ v: 1, pid: process.pid, id: liveId }))
    await symlink(target, redirected, "junction")
    assert.equal(await cleanupCodevalancheDesktopOrphanPluginRunFiles(base), 1)
    assert.deepEqual((await readdir(base)).sort(), [path.basename(live), path.basename(legacy), path.basename(unknown), path.basename(redirected)].sort())
    assert.equal(await readFile(path.join(target, "keep.txt"), "utf8"), "keep")
  } finally { await rm(root, { recursive: true, force: true }) }
})
