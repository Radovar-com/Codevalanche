import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { after, before, test } from "node:test"

import {
  attestPidExited,
  authorizeNative,
  buildNativeSupervisor,
  capability,
  cleanupNativeBuild,
  fixturePath,
  isPidAlive,
  launchNative,
  nativeSupervisorImplementation,
  runAuthorizedNative,
  waitFor,
  type NativeBuild,
} from "./helpers/windowsProcessSupervisorNativeHarness.mts"

const repoRoot = process.cwd()
const rustSource = path.join(repoRoot, "desktop", "native", "rust", "process-supervisor", "src", "main.rs")
let build: NativeBuild | null = null

test("native start-time probe reads the same UTC ticks as the legacy process identity source", () => {
  assert.ok(build)
  const probe = spawnSync(build.helper,["--process-start-ticks",String(process.pid)],{encoding:"utf8",windowsHide:true})
  assert.equal(probe.status,0,probe.stderr)
  const result = JSON.parse(probe.stdout)
  assert.equal(result.schema,"codevalanche.process-start@1")
  assert.equal(result.pid,process.pid)
  const legacy = execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",`(Get-Process -Id ${process.pid}).StartTime.ToUniversalTime().Ticks.ToString()`],{encoding:"utf8",windowsHide:true}).trim()
  assert.equal(result.creationTicks,legacy)
  const invalid = spawnSync(build.helper,["--process-start-ticks","0"],{encoding:"utf8",windowsHide:true})
  assert.notEqual(invalid.status,0)
  assert.equal(invalid.stdout,"")
})

function jsonLines(text: string): ReadonlyArray<Record<string, unknown>> {
  return text.trim().split(/\r?\n/u).filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

async function liveTreePids(live: ReturnType<typeof launchNative>): Promise<readonly number[]> {
  await waitFor(
    () => jsonLines(live.stdout()).filter((entry) => entry.event === "heartbeat").length >= 3,
    `Rust target tree did not form\n${live.stdout()}\n${live.stderr()}`,
  )
  const heartbeats = jsonLines(live.stdout()).filter((entry) => entry.event === "heartbeat")
  assert.deepEqual(heartbeats.map((entry) => entry.label).sort(), ["child", "grandchild", "root"])
  const pids = heartbeats.map((entry) => Number(entry.pid))
  assert.ok(pids.every((pid) => Number.isSafeInteger(pid) && pid > 0))
  return pids
}

before(() => {
  assert.equal(
    nativeSupervisorImplementation,
    "native_rust",
    "this zero-skip suite must be launched with CODEVALANCHE_NATIVE_SUPERVISOR_IMPLEMENTATION=native_rust",
  )
  build = buildNativeSupervisor()
  assert.equal(path.basename(String(build.receipt.compilerPath)).toLowerCase(), "rustc.exe")
  assert.equal(realpathSync(String(build.receipt.sourcePath)), realpathSync(rustSource))
  assert.equal(
    build.receipt.sourceSha256,
    createHash("sha256").update(readFileSync(rustSource)).digest("hex"),
  )
  assert.equal(
    build.receipt.executableSha256,
    createHash("sha256").update(readFileSync(build.helper)).digest("hex"),
  )
})

after(() => cleanupNativeBuild(build))

test("Rust job helper rejects unsupported protocol arguments before target creation", () => {
  assert.ok(build)
  const marker = path.join(build.root, "invalid-arguments-marker.txt")
  const result = spawnSync(build.helper, [
    "--protocol", "2",
    "--parent-pid", String(process.pid),
    "--capability-sha256", "0".repeat(64),
    "--source-sha256", String(build.receipt.sourceSha256),
    "--cwd", build.root,
    "--", process.execPath, fixturePath, "marker", marker,
  ], { cwd: build.root, input: "", encoding: "utf8", windowsHide: true })
  assert.equal(result.status, 64, result.stderr)
  assert.equal(result.stderr, "CODEVALANCHE-SUPERVISOR-ERROR/2 invalid_arguments\n")
  assert.equal(existsSync(marker), false)
})

test("Rust job PREPARED receipt keeps the target suspended until its exact ACK", async () => {
  assert.ok(build)
  const marker = path.join(build.root, "prepared-ack-marker.txt")
  const live = launchNative(build, build.root, process.execPath, [fixturePath, "marker", marker])
  let targetPid = 0
  try {
    const prepared = await live.prepared
    targetPid = Number(prepared.receipt.targetPid)
    assert.equal(prepared.receipt.implementation, "native_rust")
    assert.equal(prepared.receipt.containment, "job")
    assert.equal(prepared.receipt.filesystemContainment, "host")
    assert.equal(prepared.receipt.processContainment, "job_object_kill_on_close")
    assert.equal(prepared.receipt.processInJob, true)
    assert.equal(prepared.receipt.pidInJob, true)
    assert.equal(prepared.receipt.targetStdin, "null")
    assert.equal(prepared.receipt.networkPolicy, "inherited")
    assert.equal(prepared.receipt.tokenAppContainer, null)
    assert.equal(existsSync(marker), false, "target ran before receipt-bound RESUME")
    await authorizeNative(live)
    const result = await live.closed
    assert.equal(result.code, 1000, live.stderr())
    assert.equal(existsSync(marker), true)
  } finally {
    if (isPidAlive(live.child.pid ?? 0)) {
      live.control.write("CODEVALANCHE-SUPERVISOR-STOP/3\n")
      await live.closed.catch(() => undefined)
    }
    if (isPidAlive(targetPid)) process.kill(targetPid)
    await attestPidExited(targetPid, "Rust PREPARED target cleanup")
  }
})

test("Rust job transfers inherited environment and exposes null stdin as EOF", async () => {
  assert.ok(build)
  const previous = process.env.CODEVALANCHE_SUPERVISOR_TEST_ENV
  const sentinel = `rust-job-env-${process.pid}`
  process.env.CODEVALANCHE_SUPERVISOR_TEST_ENV = sentinel
  try {
    const script = [
      "const chunks = [];",
      "process.stdin.on('data', (chunk) => chunks.push(chunk));",
      "process.stdin.on('end', () => process.stdout.write(JSON.stringify({ bytes: Buffer.concat(chunks).length, env: process.env.CODEVALANCHE_SUPERVISOR_TEST_ENV ?? null }) + '\\n'));",
      "process.stdin.resume();",
    ].join(" ")
    const result = await runAuthorizedNative(build, build.root, process.execPath, ["-e", script])
    assert.equal(result.code, 1000, result.stderr)
    assert.deepEqual(jsonLines(result.stdout), [{ bytes: 0, env: sentinel }])
  } finally {
    if (previous === undefined) delete process.env.CODEVALANCHE_SUPERVISOR_TEST_ENV
    else process.env.CODEVALANCHE_SUPERVISOR_TEST_ENV = previous
  }
})

test("Rust job rejects every hostile authorization frame without running target code", async () => {
  assert.ok(build)
  for (const mode of ["malformed", "wrong", "duplicate", "oversized", "stop", "trailing"] as const) {
    const marker = path.join(build.root, `${mode}-rust-authorization-marker.txt`)
    const live = launchNative(build, build.root, process.execPath, [fixturePath, "marker", marker], 5_000)
    const prepared = await live.prepared
    const preparedHash = createHash("sha256").update(Buffer.from(prepared.frame, "utf8")).digest("hex")
    const valid = `CODEVALANCHE-SUPERVISOR-RESUME/3 ${live.cap.hash} ${preparedHash}\n`
    if (mode === "malformed") live.control.write("CODEVALANCHE-SUPERVISOR-RESUME/3 invalid\n")
    else if (mode === "wrong") live.control.write(`CODEVALANCHE-SUPERVISOR-RESUME/3 ${live.cap.hash} ${"0".repeat(64)}\n`)
    else if (mode === "duplicate") live.control.write(valid + valid)
    else if (mode === "oversized") live.control.write(`${"X".repeat(192)}\n`)
    else if (mode === "stop") live.control.write("CODEVALANCHE-SUPERVISOR-STOP/3\n")
    else live.control.write(`${valid}X`)

    const result = await live.closed
    assert.equal(result.code, mode === "stop" ? 0 : 67, `${mode}: ${live.stderr()}`)
    const expectedError = mode === "malformed"
      ? "resume_authorization_invalid"
      : mode === "wrong"
        ? "resume_authorization_mismatch"
        : mode === "oversized"
          ? "resume_authorization_oversized"
          : mode === "stop"
            ? null
            : "resume_authorization_duplicate_or_trailing"
    if (expectedError !== null) assert.match(live.stderr(), new RegExp(expectedError))
    assert.equal(existsSync(marker), false, `${mode}: target ran without valid authorization`)
    await attestPidExited(Number(prepared.receipt.targetPid), `${mode} Rust pre-resume target`)
  }
})

test("Rust watcher handoff linearizes lifetime authority before the sole target resume", () => {
  const source = readFileSync(rustSource, "utf8")
  const watcherStart = source.indexOf("fn start(", source.indexOf("impl Watcher"))
  const lifetimeRead = source.indexOf("read_bounded_line(", watcherStart)
  const stopBranch = source.indexOf("if frame == STOP_FRAME_V3", lifetimeRead)
  const typedStopExit = source.indexOf("code: EXIT_CAPABILITY_ENDED", stopBranch)
  const typedStop = source.indexOf('name: "capability_stop".to_string()', typedStopExit)
  const watcherConstructed = source.indexOf("let mut watcher = Self", typedStop)
  const readinessDeadline = source.indexOf("let deadline = std::time::Instant::now()", watcherConstructed)
  const settledCheck = source.indexOf("if watcher.finished()", watcherConstructed)
  const deadlineCheck = source.indexOf("if std::time::Instant::now() >= deadline", settledCheck)
  const deadlineFailure = source.indexOf(
    'return fail(EXIT_INTERNAL, "cleanup_uncertain_lifetime_watcher")',
    deadlineCheck,
  )
  const pendingIoCheck = source.indexOf("GetThreadIOPendingFlag(watcher.thread", settledCheck)
  const pendingIoFailure = source.indexOf("if inspected == FALSE", pendingIoCheck)
  const pendingIoFailureReturn = source.indexOf(
    'return fail(EXIT_INTERNAL, "cleanup_uncertain_lifetime_watcher")',
    pendingIoFailure,
  )
  const pendingIoArmed = source.indexOf("if io_pending != FALSE", pendingIoFailureReturn)
  const watcherDispose = source.indexOf("fn dispose(", pendingIoArmed)
  const lifetimeInstall = source.indexOf("let mut lifetime_watcher = Watcher::start(")
  const parentRecheck = source.indexOf("let parent_alive_before_resume", lifetimeInstall)
  const cancellationRecheck = source.indexOf(
    "lifetime_watcher.resume_target_unless_finished(",
    lifetimeInstall,
  )
  const targetResume = source.indexOf("ResumeThread(target_thread)")

  assert.ok(lifetimeRead > watcherStart, "lifetime watcher does not retain the bounded control read")
  assert.ok(stopBranch > lifetimeRead, "lifetime control frames are no longer parsed after the bounded read")
  assert.ok(typedStopExit > stopBranch, "valid queued STOP no longer retains EXIT_CAPABILITY_ENDED")
  assert.ok(typedStop > typedStopExit, "valid queued STOP no longer settles as capability_stop")
  assert.ok(watcherConstructed > typedStop, "lifetime watcher is not constructed around the typed read")
  assert.ok(readinessDeadline > watcherConstructed, "lifetime readiness has no bounded deadline")
  assert.ok(settledCheck > watcherConstructed, "settled lifetime authority is not accepted before return")
  assert.ok(deadlineCheck > settledCheck, "lifetime readiness deadline is not checked")
  assert.ok(deadlineFailure > deadlineCheck, "lifetime readiness timeout is not fail-closed")
  assert.ok(pendingIoCheck > settledCheck, "lifetime readiness does not inspect actual pending thread IO")
  assert.ok(pendingIoFailure > pendingIoCheck, "pending-IO inspection failure is not checked")
  assert.ok(pendingIoFailureReturn > pendingIoFailure, "pending-IO inspection failure can spin")
  assert.ok(pendingIoArmed > pendingIoCheck, "pending ReadFile is not the watcher linearization point")
  assert.equal(
    source.slice(watcherConstructed, watcherDispose).includes("PeekNamedPipe("),
    false,
    "readiness bypasses the bounded frame consumer",
  )
  assert.equal(source.includes("worker_ready.store(true"), false, "software readiness flag returned")
  assert.ok(lifetimeInstall > pendingIoArmed, "lifetime watcher installation is not ordered after IO readiness")
  assert.ok(parentRecheck > lifetimeInstall, "parent lifetime is not rechecked after watcher installation")
  assert.ok(cancellationRecheck > parentRecheck, "settled STOP/EOF is not synchronized before resume")
  assert.ok(targetResume > watcherStart, "target resume boundary is missing")
  assert.equal(
    source.indexOf("ResumeThread(target_thread)", targetResume + 1),
    -1,
    "target has more than one resume boundary",
  )
})

test("Rust watcher completion and target resume share one mutex handoff", () => {
  const source = readFileSync(rustSource, "utf8")
  const workerStart = source.indexOf("let worker = std::thread::spawn")
  const publicationLock = source.indexOf("worker_outcome.lock()", workerStart)
  const publicationDone = source.indexOf("worker_done.store(true", publicationLock)
  const publicationFailureBranch = source.indexOf("} else {", publicationLock)
  const inputClose = source.indexOf("CloseHandle(input.0)", publicationLock)
  const handoffStart = source.indexOf("fn resume_target_unless_finished(", source.indexOf("impl Watcher"))
  const handoffLock = source.indexOf("let _handoff = self", handoffStart)
  const handoffCompletionCheck = source.indexOf("self.finished()", handoffLock)
  const targetResume = source.indexOf("ResumeThread(target_thread)", handoffCompletionCheck)
  const runStart = source.indexOf("fn run(argv:")
  const handoffCall = source.indexOf("lifetime_watcher.resume_target_unless_finished(", runStart)

  assert.ok(handoffStart > workerStart, "watcher has no synchronized resume handoff")
  assert.ok(publicationLock > workerStart, "watcher completion is not mutex-published")
  assert.ok(publicationDone > publicationLock, "watcher completion does not publish its settled state")
  assert.ok(
    publicationDone < publicationFailureBranch,
    "watcher completion leaves the outcome mutex before publishing its settled state",
  )
  assert.ok(publicationDone < inputClose, "watcher completion is visible only after leaving its handoff")
  assert.ok(handoffLock > handoffStart, "target resume does not enter the completion mutex")
  assert.ok(
    handoffCompletionCheck > handoffLock,
    "target resume does not recheck completion inside the mutex",
  )
  assert.ok(targetResume > handoffCompletionCheck, "target resumes outside the completion mutex")
  assert.equal(
    source.slice(handoffLock, targetResume).includes("drop(_handoff)"),
    false,
    "target resume releases the completion mutex before the handoff",
  )
  assert.ok(handoffCall > runStart, "the run path bypasses the synchronized resume handoff")
  assert.equal(
    source.indexOf("ResumeThread(target_thread.get())"),
    -1,
    "the run path retains an unsynchronized resume boundary",
  )
})

test("Rust child hang teardown observes CLEANUP and leaves the complete tree orphan-free", async () => {
  assert.ok(build)
  const marker = path.join(build.root, "rust-stop-tree.log")
  const live = launchNative(build, build.root, process.execPath, [fixturePath, "tree", marker])
  await authorizeNative(live)
  const pids = await liveTreePids(live)
  live.control.write("CODEVALANCHE-SUPERVISOR-STOP/3\n")
  const cleanup = await live.cleanup
  const result = await live.closed
  assert.equal(result.code, 1000, live.stderr())
  assert.equal(cleanup.receipt.implementation, "native_rust")
  assert.equal(cleanup.receipt.jobClosed, true)
  assert.equal(cleanup.receipt.targetExited, true)
  for (const pid of pids) await attestPidExited(pid, "Rust STOP tree")
})

test("Rust parent crash closes the supervised tree before the helper exits", async () => {
  assert.ok(build)
  const parent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: build.root,
    stdio: "ignore",
    windowsHide: true,
  })
  assert.ok(parent.pid)
  const marker = path.join(build.root, "rust-parent-crash-tree.log")
  const live = launchNative(
    build,
    build.root,
    process.execPath,
    [fixturePath, "tree", marker],
    10_000,
    capability(),
    parent.pid,
  )
  let pids: readonly number[] = []
  try {
    await authorizeNative(live)
    pids = await liveTreePids(live)
    assert.equal(parent.kill(), true)
    await new Promise<void>((resolve) => parent.once("close", () => resolve()))
    const cleanup = await live.cleanup
    assert.equal((await live.closed).code, 1000, live.stderr())
    assert.equal(cleanup.receipt.jobClosed, true)
    assert.equal(cleanup.receipt.targetExited, true)
    for (const pid of pids) await attestPidExited(pid, "Rust parent-crash tree")
  } finally {
    if (isPidAlive(parent.pid ?? 0)) parent.kill()
    if (isPidAlive(live.child.pid ?? 0)) live.child.kill()
    for (const pid of pids) {
      if (isPidAlive(pid)) process.kill(pid)
      await attestPidExited(pid, "Rust parent-crash tree cleanup")
    }
  }
})

test("Rust restart and upgrade replacement never overlaps the retired process tree", async () => {
  assert.ok(build)
  const retiredMarker = path.join(build.root, "rust-upgrade-retired-tree.log")
  const retired = launchNative(build, build.root, process.execPath, [fixturePath, "tree", retiredMarker])
  let retiredPids: readonly number[] = []
  let replacementPid = 0
  try {
    await authorizeNative(retired)
    retiredPids = await liveTreePids(retired)
    assert.equal(retired.child.kill(), true)
    await retired.closed
    for (const pid of retiredPids) await attestPidExited(pid, "Rust retired upgrade tree")

    const replacementMarker = path.join(build.root, "rust-upgrade-replacement-marker.txt")
    const replacement = launchNative(
      build,
      build.root,
      process.execPath,
      [fixturePath, "marker", replacementMarker, "replacement"],
    )
    const prepared = await authorizeNative(replacement)
    replacementPid = Number(prepared.receipt.targetPid)
    assert.ok(retiredPids.every((pid) => pid !== replacementPid && !isPidAlive(pid)))
    const cleanup = await replacement.cleanup
    assert.equal((await replacement.closed).code, 1000, replacement.stderr())
    assert.equal(cleanup.receipt.preparedFrameSha256, createHash("sha256")
      .update(Buffer.from(prepared.frame, "utf8"))
      .digest("hex"))
    assert.equal(existsSync(replacementMarker), true)
    await attestPidExited(replacementPid, "Rust upgrade replacement")
  } finally {
    if (isPidAlive(retired.child.pid ?? 0)) retired.child.kill()
    for (const pid of retiredPids) {
      if (isPidAlive(pid)) process.kill(pid)
      await attestPidExited(pid, "Rust retired upgrade tree cleanup")
    }
    if (isPidAlive(replacementPid)) process.kill(replacementPid)
    await attestPidExited(replacementPid, "Rust upgrade replacement cleanup")
  }
})

test("violent Rust helper death still closes the Job and reaps the complete target tree", async () => {
  assert.ok(build)
  const marker = path.join(build.root, "rust-crash-tree.log")
  const live = launchNative(build, build.root, process.execPath, [fixturePath, "tree", marker])
  let pids: readonly number[] = []
  try {
    await authorizeNative(live)
    pids = await liveTreePids(live)
    assert.equal(live.child.kill(), true)
    await live.closed
    for (const pid of pids) await attestPidExited(pid, "Rust helper-death tree")
  } finally {
    if (isPidAlive(live.child.pid ?? 0)) live.child.kill()
    for (const pid of pids) {
      if (isPidAlive(pid)) process.kill(pid)
      await attestPidExited(pid, "Rust helper-death tree cleanup")
    }
  }
})
