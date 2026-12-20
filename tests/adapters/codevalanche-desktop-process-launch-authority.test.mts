import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { buildCodevalancheDesktopProcessLaunchPlan } from
  "../../lib/desktop/codevalancheDesktopProcessLaunchAuthority.ts"

test("Windows batch CLI receives hostile arguments literally without command execution", { skip: process.platform !== "win32" }, () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "cv-cli-argv-")))
  try {
    const recorder = path.join(root, "recorder.cjs")
    const output = path.join(root, "argv.json")
    const injected = path.join(root, "injected.txt")
    writeFileSync(recorder, 'require("node:fs").writeFileSync(process.env.CV_ARGV_OUTPUT, JSON.stringify(process.argv.slice(2)))')
    const args = ["auth", "%CV_ARGV_EXPANSION%", "!CV_ARGV_EXPANSION!", `\" & echo INJECTED>\"${injected}\" & rem \"`, "a&b|c<d>e^f", "a b", ""]
    for (const name of ["claude.cmd", "claude%CV_ARGV_EXPANSION%.cmd", "claude & tools.cmd"]) {
      const executable = path.join(root, name)
      writeFileSync(executable, '@echo off\r\n"%CV_ARGV_NODE%" "%CV_ARGV_RECORDER%" %*\r\n')
      rmSync(output, { force: true })
      const plan = buildCodevalancheDesktopProcessLaunchPlan({ caller: "claude-auth", executable, args })
      assert.ok(plan.ok)
      const child = spawnSync(plan.command, plan.args, { ...plan.spawnOptions, windowsHide: true, cwd: root,
        env: { ...process.env, CV_ARGV_NODE: process.execPath, CV_ARGV_RECORDER: recorder, CV_ARGV_OUTPUT: output, CV_ARGV_EXPANSION: "EXPANDED" }, encoding: "utf8", timeout: 10_000 })
      assert.equal(existsSync(injected), false, "an argument executed a second command")
      assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`)
      assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), args)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("macOS launch canonicalizes an installed CLI symlink before direct spawn", {
  skip: process.platform === "win32",
}, () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "codevalanche-process-symlink-")))
  const target = path.join(root, "claude-native")
  const symlink = path.join(root, "claude")
  writeFileSync(target, "#!/bin/sh\nexit 0\n", "utf8")
  chmodSync(target, 0o700)
  symlinkSync(target, symlink)

  try {
    const plan = buildCodevalancheDesktopProcessLaunchPlan({
      caller: "claude-auth",
      executable: symlink,
      args: ["auth", "login"],
      platform: "darwin",
    })

    assert.equal(plan.ok, true)
    if (!plan.ok) return
    assert.equal(plan.command, realpathSync.native(target))
    assert.deepEqual(plan.args, ["auth", "login"])
    assert.deepEqual(plan.spawnOptions, { shell: false })
  } finally {
    unlinkSync(symlink)
    unlinkSync(target)
    rmdirSync(root)
  }
})

test("macOS launch rejects a world-writable canonical executable", {
  skip: process.platform === "win32",
}, () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "codevalanche-process-world-write-")))
  const executable = path.join(root, "claude")
  writeFileSync(executable, "#!/bin/sh\nexit 0\n", "utf8")
  chmodSync(executable, 0o703)

  try {
    const plan = buildCodevalancheDesktopProcessLaunchPlan({
      caller: "claude-auth",
      executable,
      args: ["auth", "status", "--json"],
      platform: "darwin",
    })

    assert.equal(plan.ok, false)
    assert.equal(plan.receipt.reason, "process_launch_executable_untrusted")
  } finally {
    unlinkSync(executable)
    rmdirSync(root)
  }
})

test("macOS launch rejects a canonical file without execute permission", {
  skip: process.platform === "win32",
}, () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "codevalanche-process-not-executable-")))
  const executable = path.join(root, "claude")
  writeFileSync(executable, "fixture", "utf8")
  chmodSync(executable, 0o600)

  try {
    const plan = buildCodevalancheDesktopProcessLaunchPlan({
      caller: "claude-auth",
      executable,
      args: ["auth", "status", "--json"],
      platform: "darwin",
    })

    assert.equal(plan.ok, false)
    assert.equal(plan.receipt.reason, "process_launch_executable_untrusted")
  } finally {
    unlinkSync(executable)
    rmdirSync(root)
  }
})

/**
 * This one was skipped BY PLATFORM, and on the wrong side of the comparison:
 * `skip: process.platform === "win32"` skipped the Windows rule on Windows and
 * ran it everywhere else. The verdict itself is platform-parameterised -- the
 * plan is built with `platform: "win32"` -- so the rule can be checked on any
 * host. The only host-dependent part is creating a symlink at all, which
 * Windows refuses without Developer Mode or elevation, so that is what the
 * skip is now conditioned on, and it names the reason instead of a platform.
 */
test("Windows launch keeps rejecting executable symlink indirection", (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "codevalanche-process-windows-symlink-")))
  const target = path.join(root, "claude-target.cmd")
  const symlink = path.join(root, "claude.cmd")
  writeFileSync(target, "@echo off\r\n", "utf8")
  try {
    symlinkSync(target, symlink)
  } catch (error) {
    unlinkSync(target)
    rmdirSync(root)
    t.skip(
      "this host cannot create a symlink, so the indirection cannot be staged: "
      + String((error as { code?: string }).code ?? error),
    )
    return
  }

  try {
    const plan = buildCodevalancheDesktopProcessLaunchPlan({
      caller: "claude-auth",
      executable: symlink,
      args: ["auth", "login"],
      platform: "win32",
    })

    assert.equal(plan.ok, false)
    assert.equal(plan.receipt.reason, "process_launch_executable_indirection")
  } finally {
    unlinkSync(symlink)
    unlinkSync(target)
    rmdirSync(root)
  }
})
