import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"

const script = pathToFileURL(path.resolve("scripts/release/foundation-candidate.mjs"))
const digest = (bytes, algorithm = "sha256", encoding = "hex") => createHash(algorithm).update(bytes).digest(encoding)
const put = (file, value) => writeFileSync(file, JSON.stringify(value))
const fileName = "Codevalanche-Desktop-Setup-1.2.3.1-stable-fixture.exe"
const exec = promisify(execFile)

function scratch(t) {
  const temp = path.resolve(".codex-temp")
  mkdirSync(temp, { recursive: true })
  assert.equal(path.relative(path.resolve("."), realpathSync(temp)), ".codex-temp")
  const directory = mkdtempSync(path.join(temp, "foundation-candidate-test-"))
  t.after(() => {
    assert.equal(path.relative(temp, path.dirname(realpathSync(directory))), "")
    rmSync(directory, { recursive: true })
  })
  return directory
}

function fixture(t) {
  const directory = scratch(t)
  const root = path.join(directory, "repo")
  const output = path.join(directory, "evidence")
  mkdirSync(path.join(root, "desktop/src-tauri"), { recursive: true })
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  git("init", "-q", "-b", "release-fixture")
  git("config", "core.hooksPath", ".no-hooks")
  git("config", "user.name", "Candidate Fixture")
  git("config", "user.email", "candidate@fixture.invalid")
  writeFileSync(path.join(root, ".gitignore"), ".codex-temp/\n")
  writeFileSync(path.join(root, "package.json"), '{\n  "version": "1.2.3"\n}\n')
  writeFileSync(path.join(root, "desktop/src-tauri/tauri.conf.json"), '{\n  "version": "1.2.3"\n}\n')
  writeFileSync(path.join(root, "desktop/src-tauri/Cargo.toml"), '[package]\nname = "codevalanche-desktop-shell"\nversion = "1.2.3"\n')
  writeFileSync(path.join(root, "desktop/src-tauri/Cargo.lock"), '[[package]]\nname = "codevalanche-desktop-shell"\nversion = "1.2.3"\n')
  git("add", ".")
  git("commit", "-qm", "Fixture base")
  const baseCommit = git("rev-parse", "HEAD")
  const calls = { build: 0, scan: 0, bench: 0 }
  let failScan = false
  let witness = true
  let auditPasses = true
  let channel = "stable"
  let wrongChannelReceipt
  let setupFile
  const operations = {
    build({ commit, version, buildOutput }) {
      calls.build++
      mkdirSync(buildOutput, { recursive: true })
      setupFile = path.join(buildOutput, fileName)
      const bytes = Buffer.from("synthetic installer " + calls.build)
      writeFileSync(setupFile, bytes)
      const installer = { fileName, size: bytes.length, sha256: digest(bytes), sha512: digest(bytes, "sha512") }
      const buildReceiptIdentity = "b".repeat(64)
      put(path.join(buildOutput, "codevalanche-desktop-tauri-build-receipt.json"), {
        schema: "codevalanche.desktop.tauri-build-receipt@1",
        commit, version, releaseBindable: true, rehearsal: false, payloadProfile: "native", channel: wrongChannelReceipt === "build" ? "dev" : channel,
        installer: { fileName, sizeBytes: bytes.length, sha512: digest(bytes, "sha512", "base64") },
        sourceIdentity: { git: { commit, dirty: false }, releaseBindable: true },
        stageObservations: { runId: "fixture-run" },
      })
      put(path.join(buildOutput, "codevalanche-desktop-package-inventory.json"), {
        schemaVersion: 2, sourceCommit: commit, installer,
        buildReceipt: { identitySha256: buildReceiptIdentity },
        lockfiles: [{ fileName: "package-lock.json" }], npmPackages: [{ name: "fixture" }], cargoPackages: [{ name: "fixture" }],
        nativePayload: { byteClasses: {
          post_bundle: { sourceCommit: commit, buildReceiptIdentity, files: [{ path: "Codevalanche.exe", sha256: "a".repeat(64), size: 18 }] },
        } },
      })
      put(path.join(buildOutput, "codevalanche-desktop-build-observations.json"), {
        schema: "codevalanche.stage-observations@1", runId: "fixture-run", outcome: "passed", complete: true,
        identity: { sourceCommit: commit, productVersion: version, payloadProfile: "native", channel: wrongChannelReceipt === "observations" ? "dev" : channel },
        stages: [
          { name: "node:audit-codevalanche-desktop-runtime-dependencies.mjs", status: auditPasses ? "passed" : "failed", exitCode: auditPasses ? 0 : 1 },
          { name: "verify:vc-runtime", status: "passed" },
        ],
      })
      put(path.join(buildOutput, "codevalanche-desktop-tauri-artifact-receipt.json"), {
        schema: "codevalanche.desktop.tauri-artifact-receipt@1", ok: true, releaseBindable: true, payloadProfile: "native",
        buildInfo: { commit, version, channel: wrongChannelReceipt === "artifact" ? "dev" : channel },
        size: { installer: { sizeBytes: bytes.length, sha256: installer.sha256, sha512: digest(bytes, "sha512", "base64") } },
      })
    },
    scan({ installer, sha256, sizeBytes }) {
      calls.scan++
      if (failScan) throw new Error("fixture interruption")
      const now = new Date().toISOString()
      return {
        schema: "codevalanche.desktop.defender-installer-scan.v1", result: "clean", scannedAt: now,
        installer: { fileName: path.basename(installer), sha256, sizeBytes },
        tool: { signatureLastUpdated: now },
      }
    },
    bench({ installer, outputDirectory }) {
      calls.bench++
      mkdirSync(outputDirectory)
      const attempts = Array.from({ length: 5 }, (_, index) => {
        const output = "first-local-project/attempt-0" + (index + 1) + "/guest"
        const attemptId = String(index + 1).padStart(12, "0")
        const draftMarker = "BENCH-DRAFT-" + attemptId
        const guest = path.join(outputDirectory, output)
        mkdirSync(guest, { recursive: true })
        writeFileSync(path.join(guest, "draft-proof.txt"), "fixture proof")
        const evidence = ["draft-proof.txt"]
        const reopenedPid = 123
        const singleInstancePid = witness === "wrong-reopened-process" && index === 4 ? 321 : reopenedPid
        if (witness !== "missing-reopened-draft" || index !== 4) {
          evidence.push("draft-after.json")
          const draftAfter = path.join(guest, "draft-after.json")
          if (witness === "unreadable-reopened-draft" && index === 4) {
            writeFileSync(draftAfter, "{broken")
          } else if (witness === "foreign-reopened-draft" && index === 4) {
            const otherDraft = path.join(outputDirectory, "first-local-project/attempt-01/guest/draft-after.json")
            writeFileSync(draftAfter, readFileSync(otherDraft))
          } else if (witness === "pid-only-reopened-draft" && index === 4) {
            put(draftAfter, { processId: reopenedPid })
          } else {
            put(draftAfter, { processId: reopenedPid, projectSelected: true, composerValue: draftMarker })
          }
        }
        const singleInstance = { beforePids: [singleInstancePid], secondPid: 456, secondExitCode: 0, afterPids: [singleInstancePid] }
        const passed = witness !== "probe-failed" || index !== 4
        if (witness) {
          evidence.push("single-instance.json")
          const composerValue = witness === "wrong-attempt" && index === 4 ? "BENCH-DRAFT-000000000001" : draftMarker
          if (witness !== "missing-file" || index !== 4) {
            put(path.join(guest, "single-instance.json"), {
              executable: "C:\\fixture\\Codevalanche.exe", passed, singleInstance,
              ui: passed ? { processId: singleInstancePid, projectSelected: true, composerVisible: true, composerValue } : null,
            })
          }
        }
        return {
          status: "passed", version: "1.2.3+1", attempt: index + 1, attemptId, draftMarker, survived: true, output, evidence,
          outsideAppSteps: [{ id: "restart", status: "passed", detail: { previousProcessId: 122, restartedProcessId: reopenedPid } }],
          ...(witness ? (passed ? { singleInstance } : {}) : { singleInstanceError: "fixture could not read the reopened draft" }),
        }
      })
      put(path.join(outputDirectory, "summary.json"), {
        installer: { name: path.basename(installer), sha256: digest(readFileSync(installer)).toUpperCase(), fileVersion: "1.2.3+1" },
        scenarios: [{ scenario: "first-local-project", status: "passed", score: "5/5", passed: 5, failed: 0, blocked: 0, attempts }],
      })
    },
  }
  return {
    options: { root, output, branch: "release-fixture", baseCommit, version: "1.2.3.1", operations },
    git, calls,
    stopScan: value => { failScan = value },
    setWitness: value => { witness = value },
    setAudit: value => { auditPasses = value },
    setChannel: value => { channel = value },
    flagWrongChannel: value => { wrongChannelReceipt = value },
    changeInstaller: () => writeFileSync(setupFile, "tampered with same filename"),
  }
}

test("resume uses verified stages and invalidates the chain when installer bytes change", async t => {
  const f = fixture(t)
  const { runFoundationCandidate } = await import(script)
  f.stopScan(true)
  await assert.rejects(runFoundationCandidate(f.options), /fixture interruption/)
  const versionCommit = f.git("rev-parse", "HEAD")
  assert.notEqual(versionCommit, f.options.baseCommit)
  assert.equal(f.git("rev-parse", "HEAD^"), f.options.baseCommit)
  assert.equal(f.git("status", "--porcelain"), "")
  assert.deepEqual(f.calls, { build: 1, scan: 1, bench: 0 })

  f.stopScan(false)
  const first = await runFoundationCandidate(f.options)
  assert.equal(first.status, "passed")
  assert.equal(first.stages.bench.score, "5/5")
  assert.equal(first.stages.singleInstance.status, "passed")
  assert.equal(first.mode, "fixture")
  assert.equal(first.commit, versionCommit)
  assert.equal(first.version, "1.2.3+1")
  assert.equal(first.stages.build.reused, true)
  assert.equal(first.stages.build.channel, "stable")
  assert.equal(JSON.parse(readFileSync(first.reportFile, "utf8")).stages.build.channel, "stable")
  assert.deepEqual(f.calls, { build: 1, scan: 2, bench: 1 })

  await runFoundationCandidate(f.options)
  assert.deepEqual(f.calls, { build: 1, scan: 2, bench: 1 })

  f.changeInstaller()
  const second = await runFoundationCandidate(f.options)
  assert.notEqual(second.installer.sha256, first.installer.sha256)
  assert.deepEqual(f.calls, { build: 2, scan: 3, bench: 2 })
})

test("resume retries only the bench after a passing draft scenario lacks a second launch proof", async t => {
  const f = fixture(t)
  f.setWitness(false)
  const { runFoundationCandidate } = await import(script)
  const result = await runFoundationCandidate(f.options)
  assert.equal(result.status, "blocked")
  assert.equal(result.stages.bench.status, "passed")
  assert.equal(result.stages.singleInstance.status, "blocked")
  assert.equal(result.stages.singleInstance.reason, "f2_single_instance_witness_missing_or_invalid")

  f.setWitness(true)
  const resumed = await runFoundationCandidate(f.options)
  assert.equal(resumed.status, "passed")
  assert.equal(resumed.commit, result.commit)
  assert.notEqual(resumed.stages.bench.summary, result.stages.bench.summary)
  assert.deepEqual(f.calls, { build: 1, scan: 1, bench: 2 })

  const completed = await runFoundationCandidate(f.options)
  assert.equal(completed.stages.bench.reused, true)
  assert.deepEqual(f.calls, { build: 1, scan: 1, bench: 2 })
  const checkpoint = JSON.parse(readFileSync(result.reportFile, "utf8"))
  assert.equal(checkpoint.status, "passed")
})

for (const [witness, reason, label = reason] of [
  ["wrong-attempt", "f2_single_instance_witness_attempt_mismatch"],
  ["missing-file", "f2_single_instance_witness_unreadable"],
  ["probe-failed", "f2_single_instance_guest_probe_did_not_pass"],
  ["wrong-reopened-process", "f2_single_instance_reopened_draft_process_mismatch"],
  ["missing-reopened-draft", "f2_single_instance_reopened_draft_missing"],
  ["unreadable-reopened-draft", "f2_single_instance_reopened_draft_unreadable"],
  ["foreign-reopened-draft", "f2_single_instance_reopened_draft_attempt_mismatch", "reopened draft from another attempt"],
  ["pid-only-reopened-draft", "f2_single_instance_reopened_draft_attempt_mismatch", "reopened draft with only a PID"],
  [false, "fixture could not read the reopened draft"],
]) {
  test("a passing bench records the reason for an unverified instance witness: " + label, async t => {
    const f = fixture(t)
    f.setWitness(witness)
    const { runFoundationCandidate } = await import(script)
    const result = await runFoundationCandidate(f.options)
    assert.equal(result.status, "blocked")
    assert.equal(result.stages.bench.status, "passed")
    assert.equal(result.stages.bench.score, "5/5")
    const checkpoint = JSON.parse(readFileSync(result.reportFile, "utf8"))
    assert.equal(checkpoint.stages.bench.status, "passed")
    assert.equal(checkpoint.stages.singleInstance.status, "blocked")
    assert.deepEqual(checkpoint.stages.singleInstance.issues.at(-1), { attempt: 5, reason })
  })
}

test("the same version bump on a different source commit gets new build and bench evidence", async t => {
  const f = fixture(t)
  const { runFoundationCandidate } = await import(script)
  const first = await runFoundationCandidate(f.options)
  f.git("switch", "-qc", "second-fixture", f.options.baseCommit)
  writeFileSync(path.join(f.options.root, "feature.txt"), "new source")
  f.git("add", "feature.txt")
  f.git("commit", "-qm", "Different base")
  const baseCommit = f.git("rev-parse", "HEAD")
  const second = await runFoundationCandidate({ ...f.options, branch: "second-fixture", baseCommit })
  assert.notEqual(second.commit, first.commit)
  assert.deepEqual(f.calls, { build: 2, scan: 2, bench: 2 })
})

test("an unsuccessful native build verification cannot reach Defender or the bench", async t => {
  const f = fixture(t)
  f.setAudit(false)
  const { runFoundationCandidate } = await import(script)
  await assert.rejects(runFoundationCandidate(f.options), /candidate_native_verification_missing_or_mismatched/)
  assert.deepEqual(f.calls, { build: 1, scan: 0, bench: 0 })
})

test("a dev build or mixed channel evidence cannot reach Defender or the bench", async t => {
  const { runFoundationCandidate } = await import(script)
  for (const [receipt, reason] of [
    ["all", /candidate_build_identity_mismatch/],
    ["build", /candidate_build_identity_mismatch/],
    ["artifact", /candidate_payload_verification_missing_or_mismatched/],
    ["observations", /candidate_native_verification_missing_or_mismatched/],
  ]) {
    const f = fixture(t)
    if (receipt === "all") f.setChannel("dev")
    else f.flagWrongChannel(receipt)
    await assert.rejects(runFoundationCandidate(f.options), reason)
    assert.deepEqual(f.calls, { build: 1, scan: 0, bench: 0 })
  }
})

function windowsFixture(t) {
  const creator = scratch(t)
  const tools = path.join(creator, "build-tools")
  const guard = path.join(tools, "guard")
  const slots = ["_build", "_build2"]
  const batons = slots.map((_, index) => path.join(tools, index === 0 ? "BASTON.txt" : "BASTON-2.txt"))
  mkdirSync(guard, { recursive: true })
  for (const slot of slots) mkdirSync(path.join(creator, slot))
  for (const baton of batons) writeFileSync(baton, "liber")
  const slotScript = path.join(creator, "build-slot-fixture.ps1")
  writeFileSync(slotScript, [
    "param($CreatorRoot, $Slot, $NodeExecutable, $NpmCli, $EvidenceDirectory)",
    "function Get-PSDrive($Name) {",
    "  $space = if (Test-Path 'npm-started') { $env:FIXTURE_SPACE_AFTER_NPM } else { $env:FIXTURE_SPACE }",
    "  [pscustomobject]@{ Free = [int]$space * 1GB }",
    "}",
    "function Get-Process {",
    "  [CmdletBinding()] param([string[]]$Name, [int]$Id)",
    "  if ($Id -or $env:FIXTURE_COMPILER_PID) {",
    "    $fixtureId = if ($Id) { $Id } else { $env:FIXTURE_COMPILER_PID }",
    "    Microsoft.PowerShell.Management\\Get-Process -Id $fixtureId -ErrorAction SilentlyContinue",
    "  }",
    "}",
    "& $env:FIXTURE_SLOT_SCRIPT @PSBoundParameters",
  ].join("\n"))
  // The project's external Job Object runner is replaced only at this boundary.
  writeFileSync(path.join(guard, "run_guarded_build.py"), [
    "import json, pathlib, subprocess, sys",
    "flags = sys.argv[1:sys.argv.index('--')]",
    "args = dict(zip(flags[::2], flags[1::2]))",
    "run = subprocess.run(sys.argv[sys.argv.index('--') + 1:], cwd=args['--cwd'], capture_output=True)",
    "pathlib.Path(args['--stdout']).write_bytes(run.stdout)",
    "pathlib.Path(args['--stderr']).write_bytes(run.stderr)",
    "pathlib.Path(args['--result']).write_text(json.dumps({'rootExitCode': run.returncode}))",
    "sys.exit(run.returncode)",
  ].join("\n"))
  let next = 0
  function build({ slot, pause = false, fail = false, space = 25, afterNpm = space, compilerPid, withCompiler = false, direct = false } = {}) {
    const root = path.join(creator, "worktree-" + ++next)
    const evidence = path.join(root, "evidence")
    mkdirSync(path.join(root, "scripts"), { recursive: true })
    mkdirSync(evidence)
    writeFileSync(path.join(root, "npm-fixture.cjs"), 'require("node:fs").writeFileSync("npm-started", "")')
    writeFileSync(path.join(root, "scripts/build-codevalanche-desktop-tauri-windows.mjs"), [
      'import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"',
      'import { spawn } from "node:child_process"',
      'import { once } from "node:events"',
      'import { setTimeout as delay } from "node:timers/promises"',
      'const { CARGO_TARGET_DIR, CARGO_BUILD_JOBS, CODEVALANCHE_DESKTOP_RELEASE_CHANNEL, FIXTURE_BATON } = process.env',
      'const channel = (await import(process.env.FIXTURE_CHANNEL_MODULE)).resolveCodevalancheDesktopBuildChannel()',
      'const compiler = process.env.FIXTURE_SPAWN_COMPILER ? spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { windowsHide: true }) : null',
      'const compilerExited = compiler && once(compiler, "exit")',
      'writeFileSync("started-tmp", JSON.stringify({ target: CARGO_TARGET_DIR, jobs: CARGO_BUILD_JOBS, override: CODEVALANCHE_DESKTOP_RELEASE_CHANNEL ?? null, channel, baton: readFileSync(FIXTURE_BATON, "utf8").trim(), compilerPid: compiler?.pid, guardPid: process.ppid }))',
      'renameSync("started-tmp", "started")',
      'for (let index = 0; process.env.FIXTURE_WAIT && !existsSync("finish") && index < 400; index++) await delay(25)',
      'if (compiler) { compiler.kill(); await compilerExited }',
      'process.exitCode = Number(process.env.FIXTURE_EXIT)',
    ].join("\n"))
    writeFileSync(path.join(root, "worker.mjs"), [
      'const { windowsOperations } = await import(process.env.FIXTURE_CANDIDATE_MODULE)',
      'const root = process.cwd()',
      'const options = { creatorRoot: process.env.FIXTURE_CREATOR, slotScript: process.env.FIXTURE_SLOT_WRAPPER }',
      'windowsOperations(root, root + "/owner.json", options).build({ buildOutput: root + "/fixture-output", evidenceDirectory: root + "/evidence" })',
    ].join("\n"))
    const env = { ...process.env }
    for (const key of Object.keys(env)) {
      if (["CARGO_TARGET_DIR", "CARGO_BUILD_JOBS", "CODEVALANCHE_DESKTOP_RELEASE_CHANNEL", "NPM_EXECPATH"].includes(key.toUpperCase())) delete env[key]
    }
    Object.assign(env, {
      npm_execpath: path.join(root, "npm-fixture.cjs"),
      cargo_build_jobs: "1",
      codevalanche_desktop_release_channel: "dev",
      FIXTURE_BATON: batons[slot === "_build2" ? 1 : 0],
      FIXTURE_CANDIDATE_MODULE: script.href,
      FIXTURE_CHANNEL_MODULE: pathToFileURL(path.resolve("scripts/codevalanche-desktop-tauri-release-binding.mjs")).href,
      FIXTURE_CREATOR: creator,
      FIXTURE_SLOT_WRAPPER: slotScript,
      FIXTURE_SLOT_SCRIPT: path.resolve("scripts/release/foundation-candidate-build-slot.ps1"),
      FIXTURE_SPACE: String(space),
      FIXTURE_SPACE_AFTER_NPM: String(afterNpm),
      FIXTURE_COMPILER_PID: compilerPid ? String(compilerPid) : "",
      FIXTURE_SPAWN_COMPILER: withCompiler ? "yes" : "",
      FIXTURE_WAIT: pause ? "yes" : "",
      FIXTURE_EXIT: fail ? "19" : "0",
    })
    if (slot) env.cargo_target_dir = path.join(creator, slot)
    const options = { cwd: root, env, windowsHide: true, timeout: 30_000 }
    const result = direct
      ? exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", slotScript, "-CreatorRoot", creator,
        "-Slot", slot, "-NodeExecutable", process.execPath, "-NpmCli", env.npm_execpath,
        "-EvidenceDirectory", path.join(evidence, "build-process-" + randomUUID())], options)
      : exec(process.execPath, ["worker.mjs"], options)
    result.catch(() => {})
    const started = path.join(root, "started")
    return {
      result,
      process: result.child,
      stop: () => writeFileSync(path.join(root, "finish"), ""),
      started: async () => {
        const completed = result.then(() => true)
        for (let index = 0; !existsSync(started) && index < 400; index++) {
          if (await Promise.race([delay(25, false), completed])) break
        }
        return JSON.parse(readFileSync(started, "utf8"))
      },
      npmStarted: () => existsSync(path.join(root, "npm-started")),
    }
  }
  return { creator, batons, build }
}

test("Windows refuses an unset, foreign, or occupied slot before starting a child", { skip: process.platform !== "win32" }, async t => {
  const f = windowsFixture(t)
  writeFileSync(f.batons[0], "another-thread 2026-11-19T09:00:00Z cargo check")
  for (const [slot, reason] of [
    [undefined, /candidate_invalid_build_slot/],
    ["_build3", /candidate_invalid_build_slot/],
    ["_build", /candidate_build_slot_busy/],
  ]) {
    const rejected = f.build({ slot })
    await assert.rejects(rejected.result, reason)
    assert.equal(rejected.npmStarted(), false)
  }
  assert.match(readFileSync(f.batons[0], "utf8"), /^another-thread/u)
})

test("Windows holds the selected baton for the build, rejects a contender, and releases on failure", { skip: process.platform !== "win32" }, async t => {
  const f = windowsFixture(t)
  const owner = f.build({ slot: "_build2", pause: true, fail: true, withCompiler: true })
  try {
    const observed = await owner.started()
    assert.equal(observed.override, null)
    assert.equal(observed.channel, "stable")
    assert.equal(observed.target, path.join(f.creator, "_build2"))
    assert.equal(observed.jobs, "8")
    assert.match(observed.baton, /foundation-candidate .+Z .+build-codevalanche-desktop-tauri-windows\.mjs/u)
    assert.equal(readFileSync(f.batons[0], "utf8"), "liber")
    const contender = f.build({ slot: "_build2" })
    await assert.rejects(contender.result, /candidate_build_slot_busy/)
    assert.equal(contender.npmStarted(), false)
    assert.ok(observed.compilerPid > 0)
    const peer = f.build({ slot: "_build", compilerPid: observed.compilerPid })
    const peerBuild = await peer.started()
    await peer.result
    assert.equal(peerBuild.target, path.join(f.creator, "_build"))
    assert.equal(readFileSync(f.batons[0], "utf8"), "liber")
    assert.notEqual(readFileSync(f.batons[1], "utf8"), "liber")
  } finally {
    owner.stop()
    await assert.rejects(owner.result, /candidate_command_failed/)
  }
  assert.equal(readFileSync(f.batons[1], "utf8"), "liber")
  const next = f.build({ slot: "_build2" })
  await next.result
  assert.equal(readFileSync(f.batons[1], "utf8"), "liber")
})

test("Windows enforces capacity again before the builder and rejects an untracked compiler", { skip: process.platform !== "win32" }, async t => {
  const f = windowsFixture(t)
  for (const [options, reason, npmStarted] of [
    [{ space: 9 }, /candidate_build_slot_space/, false],
    [{ space: 20, compilerPid: process.pid }, /candidate_untracked_cargo/, false],
    [{ space: 20, afterNpm: 9 }, /candidate_build_slot_space/, true],
  ]) {
    const build = f.build({ slot: "_build", ...options })
    await assert.rejects(build.result, reason)
    assert.equal(build.npmStarted(), npmStarted)
    assert.equal(readFileSync(f.batons[0], "utf8"), "liber")
  }
  const first = f.build({ slot: "_build", space: 20, pause: true })
  try {
    await first.started()
    const second = f.build({ slot: "_build2", space: 20 })
    await assert.rejects(second.result, /candidate_build_slot_space/)
    assert.equal(second.npmStarted(), false)
  } finally {
    first.stop()
    await first.result
  }
  assert.equal(readFileSync(f.batons[0], "utf8"), "liber")
  assert.equal(readFileSync(f.batons[1], "utf8"), "liber")
})

test("an interrupted Windows slot stays busy until its guard drains and exactly one successor claims it", { skip: process.platform !== "win32" }, async t => {
  const f = windowsFixture(t)
  const owner = f.build({ slot: "_build2", pause: true, direct: true, withCompiler: true })
  let contenders = []
  try {
    const started = await owner.started()
    assert.match(started.baton, new RegExp("pid=" + owner.process.pid + " "))
    const running = f.build({ slot: "_build2" })
    await assert.rejects(running.result, /candidate_build_slot_busy/)
    assert.equal(running.npmStarted(), false)

    const exited = once(owner.process, "exit")
    assert.equal(owner.process.kill(), true)
    await exited
    assert.doesNotThrow(() => process.kill(started.guardPid, 0))
    assert.doesNotThrow(() => process.kill(started.compilerPid, 0))
    assert.equal(readFileSync(f.batons[1], "utf8"), started.baton)
    const lingering = f.build({ slot: "_build2" })
    await assert.rejects(lingering.result, /candidate_build_slot_busy/)
    assert.equal(lingering.npmStarted(), false)
    assert.equal(readFileSync(f.batons[1], "utf8"), started.baton)
    owner.stop()
    await assert.rejects(owner.result)
    for (let index = 0; index < 400; index++) {
      try { process.kill(started.guardPid, 0) } catch (error) {
        if (error.code !== "ESRCH") throw error
        break
      }
      await delay(25)
    }
    assert.throws(() => process.kill(started.guardPid, 0), { code: "ESRCH" })

    contenders = Array.from({ length: 2 }, () => f.build({ slot: "_build2", pause: true }))
    const winner = await Promise.any(contenders.map(async contender => ({ contender, observation: await contender.started() })))
    const loser = contenders.find(contender => contender !== winner.contender)
    await assert.rejects(loser.result, /candidate_build_slot_busy/)
    assert.equal(loser.npmStarted(), false)
    assert.notEqual(winner.observation.baton, started.baton)
    winner.contender.stop()
    await winner.contender.result
    assert.equal(readFileSync(f.batons[1], "utf8"), "liber")
  } finally {
    owner.stop()
    for (const contender of contenders) contender.stop()
    await Promise.allSettled([owner.result, ...contenders.map(contender => contender.result)])
  }
})

test("Windows ignores children of a reused PID while still protecting the recorded guard", { skip: process.platform !== "win32" }, async t => {
  const f = windowsFixture(t)
  const owner = f.build({ slot: "_build", pause: true, direct: true, withCompiler: true })
  try {
    const started = await owner.started()
    const earlier = started.baton.replace(/born=(\d+)/u, (_, ticks) => "born=" + (BigInt(ticks) - 10_000_000n))
    assert.notEqual(earlier, started.baton)

    // Backdate the baton to model PID reuse against the live CIM process tree.
    writeFileSync(f.batons[1], earlier)
    const stillGuarded = f.build({ slot: "_build2" })
    await assert.rejects(stillGuarded.result, /candidate_build_slot_busy/)
    assert.equal(stillGuarded.npmStarted(), false)

    const abandoned = earlier.replace(/guard=build-process-[0-9a-f-]+ /u, "guard=build-process-" + randomUUID() + " ")
    assert.notEqual(abandoned, earlier)
    writeFileSync(f.batons[1], abandoned)
    const successor = f.build({ slot: "_build2", compilerPid: started.compilerPid })
    await successor.result
    assert.equal(successor.npmStarted(), true)
    assert.equal(readFileSync(f.batons[1], "utf8"), "liber")
    assert.equal(readFileSync(f.batons[0], "utf8"), started.baton)
    assert.doesNotThrow(() => process.kill(started.guardPid, 0))
    assert.doesNotThrow(() => process.kill(started.compilerPid, 0))
  } finally {
    owner.stop()
    await owner.result
  }
})

test("a disabled Windows slot is preserved and leaves capacity for the other slot", { skip: process.platform !== "win32" }, async t => {
  const f = windowsFixture(t)
  const disabled = "dezactivat prin decizia operatorului"
  writeFileSync(f.batons[1], disabled)
  const rejected = f.build({ slot: "_build2", space: 15 })
  await assert.rejects(rejected.result, /candidate_build_slot_(?:disabled|busy)/)
  assert.equal(rejected.npmStarted(), false)
  await f.build({ slot: "_build", space: 15 }).result
  assert.equal(readFileSync(f.batons[0], "utf8"), "liber")
  assert.equal(readFileSync(f.batons[1], "utf8"), disabled)
})

// Tipar 15: the steps between Maintainer's "da, construiește" and "da, instalează" run without hands and end in a
// receipt he can read. Below 25 GiB free the candidate stops before burning a build.
const receiptOf = result => readFileSync(path.join(path.dirname(result.reportFile), "CHITANTA.md"), "utf8")

test("a candidate stops before the build when the disk is too full, and says why in Romanian", async t => {
  const f = fixture(t)
  const { runFoundationCandidate, CANDIDATE_MIN_FREE_BYTES } = await import(script)
  f.options.operations.freeBytes = () => CANDIDATE_MIN_FREE_BYTES - 1
  const error = await runFoundationCandidate(f.options).then(() => null, caught => caught)
  assert.match(error?.message ?? "", /candidate_disk_below_25_gib: 24\.9 GiB free/)
  assert.deepEqual(f.calls, { build: 0, scan: 0, bench: 0 }, "no build is burned on a full disk")
  const reportFile = /\(evidence: (.+)\)$/u.exec(error.message)[1]
  const receipt = receiptOf({ reportFile })
  assert.match(receipt, /Verdict: oprit la construire\./)
  assert.match(receipt, /24\.9 GiB liberi, trebuie cel puțin 25/)
  assert.doesNotMatch(receipt, /candidate_/, "codes stay in result.json")

  f.options.operations.freeBytes = () => CANDIDATE_MIN_FREE_BYTES
  const passed = await runFoundationCandidate(f.options)
  assert.equal(passed.status, "passed")
  assert.equal(f.calls.build, 1)
})

test("a passing candidate leaves a receipt that waits for Maintainer's install yes and says what the installed scan proved", async t => {
  const f = fixture(t)
  const { runFoundationCandidate } = await import(script)
  const result = await runFoundationCandidate(f.options)
  assert.equal(result.status, "passed")
  assert.equal(result.receiptFile, path.join(path.dirname(result.reportFile), "CHITANTA.md"))
  assert.deepEqual(result.stages.bench.defenderInstalled, ["not_run", "not_run", "not_run", "not_run", "not_run"])
  const receipt = receiptOf(result)
  assert.match(receipt, /^# Chitanța versiunii 1\.2\.3\.1$/mu)
  assert.match(receipt, /Defender pe instalator: curat/)
  assert.match(receipt, /Banca din Sandbox: 5\/5/)
  assert.match(receipt, /Defender pe aplicația instalată: curat în 0 din 5, NEDOVEDIT/, "a bench without the installed scan is never called clean")
  assert.match(receipt, /Verdict: gata de instalat\.\*\* Instalarea pornește doar după ce scrii „da, instalează”/)
})
