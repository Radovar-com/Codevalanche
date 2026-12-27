import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import { k3Steps } from "../../teste/sabotaj/k3-restart-sweeps.ts"
import { getEnvironment } from "../../lib/config/environment.ts"

const script = fileURLToPath(new URL("../../scripts/release/write-local-release-receipt.mjs", import.meta.url))
const commit = "1".repeat(40)
const bytes = Buffer.from("synthetic installer bytes")
const sha256 = createHash("sha256").update(bytes).digest("hex")
const sha512 = createHash("sha512").update(bytes).digest("base64")
const scenarioName = "first-local-project"
const version = "1.1.77.12"
// The tests make their own commits, in a folder of their own that only borrows this repository's
// objects: one that descends from the first public commit, as a real test revision does, and one that does not.
const repository = fileURLToPath(new URL("../..", import.meta.url))
const firstPublicSource = "e65b25110b44da4cba78317262b752216a9bf334"
const objects = mkdtempSync(path.join(realpathSync(tmpdir()), "cv-s9-objects-"))
after(() => rmSync(objects, { recursive: true, force: true }))
const gitObjects = {
  GIT_OBJECT_DIRECTORY: objects,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: path.resolve(repository, git(["rev-parse", "--git-path", "objects"])),
}
function git(args, env = {}) {
  const result = spawnSync("git", args, { cwd: repository, encoding: "utf8", windowsHide: true, env: { ...getEnvironment(), ...env } })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}
const ownCommit = (...parents) => git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit-tree",
  `${firstPublicSource}^{tree}`, ...parents.flatMap((parent) => ["-p", parent]), "-m", "test revision"], gitObjects)
const k1TestRevision = ownCommit(firstPublicSource)
const [k2TestRevision, k3TestRevision, k4TestRevision] = [k1TestRevision, k1TestRevision, k1TestRevision]
const unrelatedRevision = ownCommit()
function fromAnotherHistory(k) {
  k.evidenceArgs[k.evidenceArgs.length - 1] = unrelatedRevision
  k.witness.checkout.before.commit = k.witness.checkout.after.commit = unrelatedRevision
}
const put = (file, value) => writeFileSync(file, "\uFEFF" + JSON.stringify(value))

function fixture(t) {
  const temp = realpathSync(tmpdir())
  const directory = mkdtempSync(path.join(temp, "cv-s9-receipt-"))
  t.after(() => {
    assert.equal(path.relative(temp, path.dirname(realpathSync(directory))), "")
    rmSync(directory, { recursive: true })
  })
  const installer = path.join(directory, "fixture.exe")
  const buildFile = path.join(directory, "build.json")
  const output = path.join(directory, "release-receipt.json")
  const build = {
    schema: "codevalanche.desktop.tauri-build-receipt@1", shell: "tauri", commit,
    version: "1.1.77+12", installIdentity: "production", rehearsal: false, releaseBindable: true,
    installer: { path: installer, fileName: "fixture.exe", sizeBytes: bytes.length, sha512 },
  }
  writeFileSync(installer, bytes)
  function run({ summaryPath, treapta2Path, evidenceArgs = [], expectedCommit = commit } = {}) {
    put(buildFile, build)
    return spawnSync(process.execPath, [script, "--installer", installer, "--build-receipt", buildFile,
      "--commit", expectedCommit, ...(summaryPath ? ["--bench-summary", summaryPath] : []),
      ...(treapta2Path ? ["--treapta2-receipt", treapta2Path] : []), ...evidenceArgs], {
      encoding: "utf8",
      env: { ...gitObjects, CODEVALANCHE_DESKTOP_INSTALLED_SMOKE_PASSED: "1", CODEVALANCHE_DESKTOP_UPDATE_INSTALL_SMOKE_PASSED: "1" },
    })
  }
  return { directory, build, output, run }
}

function bench(directory, scenario = scenarioName) {
  const root = path.join(directory, "qa")
  const summaryPath = path.join(root, "summary.json")
  const output = scenario + "/attempt-01/guest"
  const guestDir = path.join(root, output)
  mkdirSync(guestDir, { recursive: true })
  const guest = {
    scenario, attemptId: "A".repeat(12), version, status: "passed", survived: true,
    installerSha256: sha256.toUpperCase(), steps: [{ id: "cold-reopen", status: "passed" }],
    evidence: ["draft-after.json"],
  }
  const host = { ...guest, attempt: 1, output, sandboxStarted: true, cleanupFailed: false }
  const report = {
    installer: { name: "fixture.exe", fileVersion: version, sha256: sha256.toUpperCase() },
    scenarios: [{ scenario, status: "passed", score: "1/1",
      complete: true, planned: 1, attempted: 1, passed: 1, failed: 0, blocked: 0, notRun: 0, attempts: [host] }],
  }
  function save({ guestResult = guest } = {}) {
    put(summaryPath, report)
    put(path.join(guestDir, "..", "host.json"), host)
    if (guestResult) put(path.join(guestDir, "result.json"), guestResult)
  }
  return { summaryPath, guestDir, guest, host, report, save }
}

function addBenchExecution(bench) {
  const execution = {
    schema: "codevalanche.installer-guest-execution@1", attemptId: bench.guest.attemptId,
    setupSha256: sha256.toUpperCase(), installedExecutableSha256: "B".repeat(64), exitCode: 0,
    requestedAtUtc: "2026-12-02T00:00:01.0000000Z", exitObservedAtUtc: "2026-12-02T00:00:01.4500000Z",
    process: { id: 12071, startedAtUtc: "2026-12-02T00:00:01.0100000Z", observedAtUtc: "2026-12-02T00:00:01.0300000Z" },
    journal: { change: "absent", beforeSha256: null, afterSha256: null, matchesLaunchedInstaller: false, newRecords: [] },
  }
  const steps = [{ id: "install", status: "passed", startMs: 300, endMs: 800,
    detail: { exitCode: 0, productVersion: version, executable: "C:\\BenchApps\\Codevalanche\\Codevalanche.exe" } }]
  bench.guest.installerExecution = bench.host.installerExecution = execution
  bench.guest.outsideAppSteps = bench.host.outsideAppSteps = steps
  return execution
}

function benchMatchedJournal(processId) {
  return { change: "replaced", beforeSha256: "C".repeat(64), afterSha256: "D".repeat(64), matchesLaunchedInstaller: true,
    newRecords: ["from=1.1.76+5", "to=1.1.77+12", "mutex=Local\\Codevalanche.Installer." + processId + ".2000",
      "armed", "writing", "committed"] }
}

function addBenchReopen(bench) {
  const execution = addBenchExecution(bench)
  const startedEpochMs = Date.parse(execution.exitObservedAtUtc) + 5000
  const processId = 12073
  bench.guest.outsideAppSteps.push({ id: "restart", status: "passed", startMs: 5300, endMs: 6800,
    detail: { previousProcessId: 12072, restartedProcessId: processId } })
  const evidenceName = "reopen-performance.json"
  bench.guest.evidence.push(evidenceName)
  const evidencePath = path.join(path.dirname(bench.summaryPath), bench.host.output, evidenceName)
  const observation = {
    schema: "codevalanche.windows-sandbox.reopen-performance@1", launchKind: "process-cold-restored-project",
    status: "measured", reason: null, attemptId: bench.guest.attemptId,
    installerSha256: sha256.toUpperCase(), executableSha256: execution.installedExecutableSha256,
    artifactVersion: "1.1.77-stable-abcdef1+12", processId, startedEpochMs,
    interactiveEpochMs: startedEpochMs + 1250, studioInteractiveMs: 1223,
    idleSampledAtEpochMs: startedEpochMs + 31250, idleShellPrivateBytes: 106954752,
  }
  return { observation, save: () => put(evidencePath, observation) }
}

function upgradeBench(directory) {
  const b = bench(directory, "upgrade-draft")
  const previousVersion = "1.1.77+2"
  const previousBytes = Buffer.from("synthetic previous installer bytes")
  const previousInstaller = path.join(directory, "previous-fixture.exe")
  const previousKit = path.join(directory, "previous-verified.json")
  const targetKit = path.join(directory, "target-verified.json")
  const previousHash = createHash("sha256").update(previousBytes).digest("hex")
  const previousExecutableSha256 = "e".repeat(64)
  const executableSha256 = "b".repeat(64)
  writeFileSync(previousInstaller, previousBytes)
  put(previousKit, { status: "verified", installer: previousInstaller, version: previousVersion,
    source: "2".repeat(40), bytes: previousBytes.length, sha256: previousHash,
    sha512: createHash("sha512").update(previousBytes).digest("base64"), packagedExecutableSha256: previousExecutableSha256 })
  put(targetKit, { status: "verified", version: "1.1.77+12", source: commit, bytes: bytes.length,
    sha256, packagedExecutableSha256: executableSha256 })
  b.evidenceArgs = ["--upgrade-previous-installer", previousInstaller, "--upgrade-previous-kit", previousKit,
    "--upgrade-target-kit", targetKit]
  b.report.previousInstaller = { name: path.basename(previousInstaller), fileVersion: "1.1.77.2", sha256: previousHash }

  const current = addBenchExecution(b)
  const older = { ...structuredClone(current), setupSha256: previousHash, installedExecutableSha256: previousExecutableSha256 }
  Object.assign(current, {
    requestedAtUtc: "2026-12-02T00:00:12.0000000Z", exitObservedAtUtc: "2026-12-02T00:00:12.4500000Z",
    process: { id: 12074, startedAtUtc: "2026-12-02T00:00:12.0100000Z", observedAtUtc: "2026-12-02T00:00:12.0300000Z" },
    journal: benchMatchedJournal(12074),
  })
  current.journal.newRecords[0] = "from=1.1.77+2"
  const install = b.guest.outsideAppSteps[0]
  const installPrevious = { ...structuredClone(install), id: "install-previous" }
  installPrevious.detail.productVersion = "1.1.77.2"
  Object.assign(install, { startMs: 11_000, endMs: 11_500 })
  const previousProcessId = 12072, restartedProcessId = 12075
  const project = `BENCH-PROJECT-${b.guest.attemptId}`, draft = `BENCH-DRAFT-${b.guest.attemptId}`
  const steps = [installPrevious,
    { id: "launch", status: "passed", startMs: 800, endMs: 1500,
      detail: { processId: previousProcessId, executableSha256: previousExecutableSha256 } },
    { id: "close-before-upgrade", status: "passed", startMs: 9000, endMs: 10_000, detail: { processId: previousProcessId } },
    install, { id: "restart", status: "passed", startMs: 11_600, endMs: 13_000,
      detail: { previousProcessId, restartedProcessId, executableSha256 } }]
  Object.assign(b.guest, {
    previousVersion: "1.1.77.2", previousInstallerExecution: older, projectMarker: project, draftMarker: draft,
    evidence: ["draft-before.json", "draft-after.json"], outsideAppSteps: steps,
    steps: ["select-project-conversation", "type-unsent-draft", "wait-for-draft-save", "verify-restored-draft"]
      .map(id => ({ id, status: "passed" })),
  })
  Object.assign(b.host, b.guest)
  b.host.sandboxId = "7c7c2067-f64c-48c6-ae5b-02ce3bc8b301"
  const before = { processId: previousProcessId, project, studioLoaded: true, projectPresent: true, projectSelected: true,
    conversationKey: `${project}/draft-new`, composerVisible: true, composerValue: draft }
  const after = { ...before, processId: restartedProcessId }
  put(path.join(b.guestDir, "draft-before.json"), before)
  put(path.join(b.guestDir, "draft-after.json"), after)
  return { ...b, previousHash, previousExecutableSha256, executableSha256, current }
}

const readReceipt = file => JSON.parse(readFileSync(file, "utf8"))

test("K3 binds the post-scheduler observation and capture to the verified installer", t => {
  const f = fixture(t)
  const k = k3Evidence(f.directory)
  k.save()
  const run = f.run(k)
  assert.equal(run.status, 0, run.stderr)
  const { exeProbes } = readReceipt(f.output).checks
  assert.equal(exeProbes.status, "pending")
  assert.equal(exeProbes.required.K1.status, "pending")
  assert.deepEqual(exeProbes.required.K3, {
    status: "passed", installerSha256: sha256, packagedExecutableSha256, testRevision: k3TestRevision,
    draftPreserved: true, successorCount: 0, observedPastSchedulerPass: true, captureSha256: k4PngHash,
  })
})

for (const [name, change, reason] of [
  ["the wrong relaunched EXE", k => { k.witness.afterLaunch.exeSha256 = "e".repeat(64) }, "k3_executable_mismatch"],
  ["a pulse from the prior instance", k => { k.witness.afterLaunch.pulse.runId = k.witness.launchBefore }, "k3_ready_mismatch"],
  ["a dirty checkout", k => { k.witness.checkout.after.clean = false }, "k3_checkout_mismatch"],
  ["a Quit timestamp after restart", k => { k.witness.quitCompletedAt = k.witness.afterLaunch.startedAt + 1 }, "k3_attempt_mismatch"],
  ["an observation before the second sweep", k => { k.witness.observedAt = Date.parse(k.witness.scheduler.sweeps[1].utc) - 1 },
    "k3_scheduler_mismatch"],
  ["a changed draft", k => { k.witness.draft.afterSha256 = "e".repeat(64) }, "k3_draft_mismatch"],
  ["an empty draft", k => {
    k.witness.draft.beforeSha256 = k.witness.draft.afterSha256 = createHash("sha256").digest("hex")
  }, "k3_draft_mismatch"],
  ["a successor in the scoped history", k => { k.witness.historyAfter.push("extra-run") }, "k3_run_observation_mismatch"],
  ["a recorded handoff", k => { k.witness.handoffRunId = "extra-run" }, "k3_run_observation_mismatch"],
  ["an active original run", k => { k.witness.after = "running" }, "k3_run_observation_mismatch"],
  ["a second sweep claimed without a matching scheduler receipt", k => {
    k.witness.scheduler.lines[3] = k.witness.scheduler.lines[2]
  }, "k3_scheduler_mismatch"],
  ["a missing parked-ledger receipt", k => { k.witness.scheduler.lines.splice(1, 1) }, "k3_scheduler_mismatch"],
  ["another scheduler tenant", k => { k.witness.scheduler.tenant = "acct-other" }, "k3_scheduler_mismatch"],
  ["a different capture digest", k => { k.witness.capture.sha256 = "f".repeat(64) }, "k3_capture_hash_mismatch"],
  ["a fake screenshot file", k => { k.capture.bytes = Buffer.from("not a PNG") }, "k3_capture_invalid_png"],
  ["another scenario's passing step", k => { k.steps[1].nume = "Different case" }, "k3_witness_invalid"],
  ["a revision outside this repository's history", fromAnotherHistory, "k3_test_revision_untrusted"],
  ["a report from before the binding", k => { delete k.witness.checkout }, "k3_checkout_mismatch"],
  ["a retry", k => { k.result.retry = 1 }, "k3_run_failed"],
]) {
  test("K3 rejects " + name, t => {
    const f = fixture(t)
    const k = k3Evidence(f.directory)
    change(k)
    k.save()
    const run = f.run(k)
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, new RegExp(reason, "u"))
    const { exeProbes } = readReceipt(f.output).checks
    assert.equal(exeProbes.status, "failed")
    assert.deepEqual(exeProbes.required.K3, { status: "failed", reason })
  })
}

// Approved LANT-RAPID-25n/proba-scurta.txt bytes, including CRLF.
const approvedList = `# Proba scurtă pentru versiunile intermediare (aleasă de firul de teste, 25 nov 2026).
# Toate verzi pe 1.1.75. Format: id | fișier | filtru (gol = fără filtru). ~4 min de test, ~6-7 min cu pornirile.
# Ce NU acoperă (rămâne pentru campania de noapte): 20 de trimiteri la rând, starea card/fir, Delete, Coordonatorul.
# 25 nov: filtrul e „Claude” peste tot: pe un profil curat Codex nu are cont conectat, deci rulările Codex pică la pasul 1.
# Dacă d17 pică iar prin „click expirat” pe „prima”, scoate „prima|” și lasă doar „dupa-stop”.
d02 | drum-02.spec.ts | Claude
d17 | drum-17-alegere.spec.ts | prima.*Claude|dupa-stop.*Claude
d19 | drum-19-raspuns.spec.ts | Claude
# 28 nov: proba de Stop cu sarcini obișnuite (DISCIPLINA-26n/proba-d20-sarcina-28n); cere checkout cu fd53bc6582.
d20 | drum-20-stare-agent.spec.ts | stopped.*Claude
d21 | drum-21-stop.spec.ts | Claude
d22 | drum-22-coada.spec.ts | restart.*Claude
# Al șaselea, opțional, dacă încape în 10 min (~150 s):
# d24 | drum-24-revenire.spec.ts | Redeschizi
# 28 nov: P11/P14 pe installer (G Stop dublu, H Stop cu coadă, I Trimite dublu); cere checkout cu fb75990330.
d41 | drum-41-apasari-duble.spec.ts | D41.*Claude
`.replace(/\r?\n/gu, "\r\n")
const approvedListSha256 = "a081405e7a746da205ff2c08d42de828a461c04b0849d3ffbef7bce86e6d9150"
const packagedExecutableSha256 = "1".repeat(64)

function verifiedKit(directory) {
  return { status: "verified", version: "1.1.77+12", sha256, packagedExecutableSha256, bytes: 25, source: commit,
    installer: path.join(directory, "fixture.exe") }
}

const k4Png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWNg4eD/DwABSgEbukaGxwAAAABJRU5ErkJggg==", "base64")
const k4PngHash = createHash("sha256").update(k4Png).digest("hex")

function k3Evidence(directory) {
  const reportFile = path.join(directory, "playwright.json")
  const kitFile = path.join(directory, "k3-verified.json")
  const captureDirectory = "dovezi/k3-attempt"
  const slot = Date.parse("2026-12-02T00:00:01.000Z")
  const utc = offset => new Date(slot + offset).toISOString()
  const initial = 1000
  const restarted = 22000
  const first = 37300
  const second = 97305
  const launch = (pid, offset) => {
    const runId = "stacheta-" + String(pid).repeat(20)
    return { pid, runId, startedAt: slot + offset, exeSha256: packagedExecutableSha256,
      pulse: { testMode: true, pid, runId, version, homeReadyAtEpochMs: slot + offset + 300 } }
  }
  const line = (offset, elapsed, name, data) =>
    `${utc(offset)} +${elapsed.toFixed(3)}ms [info] [codevalanche-desktop] ${name} ${JSON.stringify(data)}`
  const draftHash = createHash("sha256").update("synthetic draft", "utf8").digest("hex")
  const witness = {
    checkout: {
      before: { commit: k3TestRevision, checkedAt: slot + 100, clean: true },
      after: { commit: k3TestRevision, checkedAt: slot + 99000, clean: true },
    },
    beforeLaunch: launch(1, initial), afterLaunch: launch(2, restarted),
    quitRequestedAt: slot + 20000, quitCompletedAt: slot + 21000, observedAt: slot + 98000,
    launchBefore: "stacheta-" + "1".repeat(20), launchAfter: "stacheta-" + "2".repeat(20),
    workspaceId: "local-project", conversationId: "local-conversation", runId: "original-run",
    before: "running", after: "interrupted", handoffRunId: null, stop: false,
    historyBefore: ["original-run"], historyAfter: ["original-run"],
    draft: { beforeSha256: draftHash, afterSha256: draftHash },
    captureDirectory,
    capture: { file: "capturi-maintainer/K3-dupa-quit.png", sha256: k4PngHash },
    scheduler: {
      tenant: "local-dev", startedAt: slot + restarted,
      sweeps: [{ utc: utc(first), elapsedMs: 15300 }, { utc: utc(second), elapsedMs: 75305 }],
      lines: [
        line(restarted + 120, 120, "background beat", { enabled: true, resumeSweep: true }),
        line(restarted + 150, 150, "boot.native.fn3-parked-work", {
          schema: "codevalanche.desktop.boot-timeline@1", event: "native.fn3-parked-work",
          utc: utc(restarted + 150), outcome: "ok",
        }),
        line(first, 15300, "background resume sweep", { tenant: "local-dev", report: { refusal: null } }),
        line(second, 75305, "background resume sweep", { tenant: "local-dev", report: { refusal: null } }),
      ],
    },
  }
  const result = { status: "passed", retry: 0, startTime: utc(0), duration: 100000 }
  const capture = { bytes: k4Png }
  const steps = k3Steps.map(nume => ({ nume, ok: true }))
  function save() {
    const frames = path.join(directory, captureDirectory, "capturi-maintainer")
    mkdirSync(frames, { recursive: true })
    writeFileSync(path.join(frames, "K3-dupa-quit.png"), capture.bytes)
    put(kitFile, verifiedKit(directory))
    put(reportFile, {
      stats: { startTime: utc(-1) },
      suites: [{ file: "sabotaj-9-capturi-versiune.spec.ts", specs: [{
        title: "K3 · Quit cât lucrează agentul: la repornire rularea e întreruptă și ciorna e la loc (Codex)",
        tests: [{ status: "expected", expectedStatus: "passed", results: [{ ...result, annotations: [
          ...steps.map(step => ({ type: "pas", description: JSON.stringify(step) })),
          { type: "capturi-K3", description: JSON.stringify(witness) },
        ] }] }],
      }] }],
    })
  }
  return { witness, result, capture, steps, save, evidenceArgs: ["--k3-report", reportFile, "--k3-kit", kitFile,
    "--k3-test-revision", k3TestRevision] }
}

function k4Evidence(directory) {
  const reportFile = path.join(directory, "playwright.json")
  const kitFile = path.join(directory, "installer-fixture-verified.json")
  const captureDirectory = "dovezi/k4-attempt"
  const slot = Date.parse("2026-12-02T00:00:01.000Z")
  const side = (number, startedAt) => ({
    pid: number, runId: "stacheta-" + String(number).repeat(20), startedAt, exeSha256: packagedExecutableSha256,
    pulse: {
      testMode: true, pid: number, runId: "stacheta-" + String(number).repeat(20),
      version: "1.1.77+12", homeReadyAtEpochMs: startedAt + 10,
    },
    selection: {
      workspaceId: "local-project", conversationId: "saved-conversation",
      sidebarWorkspaceId: "local-project", sidebarConversationId: "saved-conversation", sidebarCurrent: "page",
    },
  })
  const offline = {
    networkBoundary: "application-proxy-cut", captureDirectory,
    before: side(1, slot + 200), after: side(2, slot + 500),
    checkout: {
      before: { commit: k4TestRevision, clean: true, checkedAt: slot + 100 },
      after: { commit: k4TestRevision, clean: true, checkedAt: slot + 900 },
    },
    captures: {
      startup: { file: "capturi-maintainer/K4-fara-retea-pornire.png", sha256: k4PngHash },
      conversation: { file: "capturi-maintainer/K4-fara-retea-conversatie.png", sha256: k4PngHash },
    },
  }
  const kit = verifiedKit(directory)
  const result = {
    status: "passed", retry: 0, startTime: new Date(slot).toISOString(), duration: 1000,
    annotations: [{ type: "pas", description: '{"ok":true}' }, { type: "pas", description: '{"ok":true}' }],
  }
  const report = {
    stats: { startTime: new Date(slot - 100).toISOString() },
    suites: [{
      file: "sabotaj-9-capturi-versiune.spec.ts",
      specs: [{ title: "K4 · pornire fără rețea: conversațiile se văd", tests: [{
        status: "expected", expectedStatus: "passed", results: [result],
      }] }],
    }],
  }
  const captures = [k4Png, k4Png]
  function save() {
    mkdirSync(path.join(directory, captureDirectory, "capturi-maintainer"), { recursive: true })
    writeFileSync(path.join(directory, captureDirectory, "capturi-maintainer", "K4-fara-retea-pornire.png"), captures[0])
    writeFileSync(path.join(directory, captureDirectory, "capturi-maintainer", "K4-fara-retea-conversatie.png"), captures[1])
    result.annotations.push({ type: "capturi-K4", description: JSON.stringify({ offline }) })
    put(reportFile, report)
    put(kitFile, kit)
  }
  return {
    kit, result, offline, report, captures, save,
    evidenceArgs: ["--k4-report", reportFile, "--k4-kit", kitFile, "--k4-test-revision", k4TestRevision],
  }
}

function k2Evidence(directory) {
  const reportFile = path.join(directory, "playwright.json")
  const kitFile = path.join(directory, "k2-verified.json")
  const captureDirectory = "dovezi/k2-attempt"
  const slot = Date.parse("2026-12-02T00:00:01.000Z")
  const runId = "stacheta-" + "3".repeat(20)
  const captureFiles = { git: "K2-git.png", browser: "K2-browser.png" }
  const frameBytes = { git: k4Png, browser: k4Png }
  const witness = {
    checkout: {
      before: { commit: k2TestRevision, checkedAt: slot + 10, clean: true },
      after: { commit: k2TestRevision, checkedAt: slot + 900, clean: true },
    },
    captureDirectory,
    launch: { pid: 78, runId, startedAt: slot + 100, exeSha256: packagedExecutableSha256,
      pulse: { testMode: true, pid: 78, runId, version, homeReadyAtEpochMs: slot + 200 } },
    git: { branch: "k2-local", alerts: [] },
    browser: { toolbarVisible: true, alerts: [] },
    captures: Object.fromEntries(Object.entries(captureFiles).map(([key, file]) =>
      [key, { file: "capturi-maintainer/" + file, sha256: k4PngHash }])),
  }
  const result = { status: "passed", retry: 0, startTime: new Date(slot).toISOString(), duration: 1000 }
  function save() {
    const frames = path.join(directory, captureDirectory, "capturi-maintainer")
    mkdirSync(frames, { recursive: true })
    for (const [key, file] of Object.entries(captureFiles)) writeFileSync(path.join(frames, file), frameBytes[key])
    put(kitFile, verifiedKit(directory))
    put(reportFile, {
      stats: { startTime: new Date(slot - 1).toISOString() },
      suites: [{ file: "sabotaj-9-capturi-versiune.spec.ts", specs: [{
        title: "K2 · Git și Browser se încarcă", tests: [{ status: "expected", expectedStatus: "passed", results: [{
          ...result,
          annotations: [{ type: "capturi-K2", description: JSON.stringify(witness) },
            ...Array.from({ length: 2 }, () => ({ type: "pas", description: '{"ok":true}' }))],
        }] }],
      }] }],
    })
  }
  return { witness, result, frameBytes, save,
    evidenceArgs: ["--k2-report", reportFile, "--k2-kit", kitFile, "--k2-test-revision", k2TestRevision] }
}

function k1Evidence(directory) {
  const reportFile = path.join(directory, "playwright.json")
  const kitFile = path.join(directory, "k1-verified.json")
  const captureDirectory = "dovezi/k1-attempt"
  const captureFile = "K1-cinci-fisiere-inchise.png"
  const slot = Date.parse("2026-12-02T00:00:01.000Z")
  const launchId = "stacheta-" + "1".repeat(20)
  const agentRunId = "fixture-run"
  const responseId = "message:desktop-run-assistant:" + agentRunId
  const files = ["unu.txt", "doi.txt", "trei.txt", "patru.txt", "cinci.txt"]
  const witness = {
    checkout: {
      before: { commit: k1TestRevision, checkedAt: slot + 10, clean: true },
      after: { commit: k1TestRevision, checkedAt: slot + 900, clean: true },
    },
    captureDirectory,
    launch: { pid: 79, runId: launchId, startedAt: slot + 100, exeSha256: packagedExecutableSha256,
      pulse: { testMode: true, pid: 79, runId: launchId, version, homeReadyAtEpochMs: slot + 200 } },
    turn: { harness: "codex", status: "finished", runId: agentRunId, responseId,
      historyBefore: [], historyAfter: [agentRunId], submissionCount: 1,
      rows: files.map(file => ({ file, open: false, responseId })) },
    capture: { file: "capturi-maintainer/" + captureFile, sha256: k4PngHash },
  }
  const result = { status: "passed", retry: 0, startTime: new Date(slot).toISOString(), duration: 1000 }
  const kit = verifiedKit(directory)
  const frame = { bytes: k4Png }
  const steps = ["Ai un proiect deschis, cu agentul ales", "Ceri agentului cinci fișiere noi"].map(nume => ({ nume, ok: true }))
  function save() {
    const frames = path.join(directory, captureDirectory, "capturi-maintainer")
    mkdirSync(frames, { recursive: true })
    writeFileSync(path.join(frames, captureFile), frame.bytes)
    put(kitFile, kit)
    put(reportFile, {
      stats: { startTime: new Date(slot - 1).toISOString() },
      suites: [{ file: "sabotaj-9-capturi-versiune.spec.ts", specs: [{
        title: "K1 · cinci fișiere schimbate: diferențele stau închise (Codex)",
        tests: [{ status: "expected", expectedStatus: "passed", results: [{ ...result, annotations: [
          ...steps.map(step => ({ type: "pas", description: JSON.stringify(step) })),
          { type: "capturi-K1", description: JSON.stringify(witness) },
        ] }] }],
      }] }],
    })
  }
  return { witness, result, kit, steps, frame, save,
    evidenceArgs: ["--k1-report", reportFile, "--k1-kit", kitFile, "--k1-test-revision", k1TestRevision] }
}

function lantRapid(directory) {
  const campaign = path.join(directory, "lant-rapid")
  const shortList = path.join(directory, "proba-scurta.txt")
  const kitFile = path.join(directory, "installer-fixture-verified.json")
  const marker = {
    installerSha256: sha256, listSha256: approvedListSha256, list: "proba-scurta.txt",
    checkoutHead: commit, probeCodeClean: true, greenUtc: "2026-12-02T00:01:00.0000000Z",
  }
  const kit = verifiedKit(directory)
  const runs = [
    ["d02", "drum-02.spec.ts", "Claude", ["D02 (Claude)"]],
    ["d17", "drum-17-alegere.spec.ts", "prima.*Claude|dupa-stop.*Claude", ["D17 prima (Claude)", "D17 dupa-stop (Claude)"]],
    ["d19", "drum-19-raspuns.spec.ts", "Claude", ["D19 (Claude)"]],
    ["d20", "drum-20-stare-agent.spec.ts", "stopped.*Claude", ["D20 stopped (Claude)"]],
    ["d21", "drum-21-stop.spec.ts", "Claude", ["D21 (Claude)"]],
    ["d22", "drum-22-coada.spec.ts", "restart.*Claude", ["D22 restart (Claude)"]],
    ["d41", "drum-41-apasari-duble.spec.ts", "D41.*Claude", ["D41 G (Claude)", "D41 H (Claude)", "D41 I (Claude)"]],
  ].map(([id, file, filter, titles], index) => ({
    identity: { id, file, filter, sha256: packagedExecutableSha256, buildCommit: commit, testRevision: commit,
      version: "1.1.77+12", mode: "candidate-copy", profile: "clean", exitCode: 0,
      startedUtc: `2026-12-02T00:00:0${index}.0000000Z`, finishedUtc: `2026-12-02T00:00:0${index}.5000000Z` },
    report: { stats: { startTime: `2026-12-02T00:00:0${index}.100Z` },
      suites: [{ file, specs: titles.map(title => ({ title, tests: [{ results: [{ status: "passed" }] }] })) }] },
  }))
  function save(list = approvedList) {
    mkdirSync(campaign)
    writeFileSync(shortList, list)
    put(kitFile, kit)
    put(path.join(campaign, "proba-ok.json"), marker)
    for (const { identity, report } of runs) {
      const location = path.join(campaign, identity.id)
      mkdirSync(location)
      put(path.join(location, "identitate.json"), identity)
      put(path.join(location, "playwright.json"), report)
    }
  }
  return { marker, kit, runs, save,
    evidenceArgs: ["--lant-rapid-campaign", campaign, "--lant-rapid-kit", kitFile, "--lant-rapid-list", shortList] }
}

function d42(directory) {
  const runDirectory = path.join(directory, "d42")
  const kitFile = path.join(directory, "installer-fixture-verified.json")
  const kit = verifiedKit(directory)
  const identity = {
    id: "d42", file: "drum-42-trimite-o-data.spec.ts", filter: "D42 C ", sha256: packagedExecutableSha256,
    buildCommit: commit, testRevision: commit, version: "1.1.77+12", mode: "candidate-copy", profile: "clean", exitCode: 0,
    startedUtc: "2026-12-02T00:00:00.0000000Z", finishedUtc: "2026-12-02T00:00:02.0000000Z",
  }
  const before = { fel: "nu-ajunge", ture: [], drum: { cazute: 1, intrerupte: 1, trecute: 0 } }
  const after = { fel: "nu-ajunge", gest: "Trimite din nou", final: { ture: ["synthetic-run"], bule: 1 } }
  const step = nume => ({ type: "pas", description: JSON.stringify({ nume, ok: true }) })
  const verdict = {
    status: "passed", retry: 0, startTime: "2026-12-02T00:00:00.500Z",
    annotations: [
      step("Deschizi conversația"),
      { type: "dupa-cadere", description: JSON.stringify(before) },
      step("Trimiți, iar drumul dintre fereastră și motor cade o dată"),
      { type: "dupa-retrimitere", description: JSON.stringify(after) },
      step("Faci ce ar face omul: dacă mesajul e încă în căsuță, apeși Trimite din nou"),
    ],
  }
  const testCase = { expectedStatus: "passed", status: "expected", results: [verdict] }
  const spec = { title: "D42 C Cererea de trimitere nu ajunge la motor, apoi retrimiți (Codex)", tests: [testCase] }
  const report = {
    stats: { startTime: "2026-12-02T00:00:00.100Z" },
    suites: [{ file: identity.file, specs: [spec] }],
  }
  function save() {
    mkdirSync(runDirectory)
    put(kitFile, kit)
    put(path.join(runDirectory, "identitate.json"), identity)
    put(path.join(runDirectory, "playwright.json"), report)
  }
  return { kit, identity, verdict, testCase, spec, report, save,
    evidenceArgs: ["--d42-run", runDirectory, "--d42-kit", kitFile] }
}

function drumZi(directory) {
  const out = path.join(directory, "drum-zi")
  const treapta2Path = path.join(out, "chitanta.json")
  const rowsPath = path.join(out, "candidata", "pasi.jsonl")
  mkdirSync(path.dirname(rowsPath), { recursive: true })
  const steps = ["T2a", "T2b", "T2c", "T2d", "T2e"]
  const result = {
    schema: "codevalanche-proba-drum-zi.v1", fel: "candidata-treapta2", runde: 1,
    versiune: version, instalatorSha256: sha256, testeRevizie: commit,
    verdict: Object.fromEntries(steps.map(step => [step, "VERDE"])),
    pasi: steps.map(pas => ({ runda: 1, defect: null, pas, ok: true, sec: 1 })),
  }
  function save(rawRows = result.pasi) {
    put(treapta2Path, result)
    if (rawRows) writeFileSync(rowsPath, rawRows.map(row => JSON.stringify(row)).join("\r\n"))
  }
  return { treapta2Path, result, save }
}

test("local receipt binds the build and leaves unobserved S9 checks pending", t => {
  const f = fixture(t)
  const result = f.run()
  assert.equal(result.status, 0, result.stderr)
  const receipt = readReceipt(f.output)
  assert.equal(receipt.scope, "local-qa")
  assert.equal(receipt.commit, commit)
  assert.deepEqual(receipt.installer, { fileName: "fixture.exe", sha256, sha512, sizeBytes: 25 })
  assert.equal(receipt.checks.buildIdentity.status, "passed")
  assert.equal(receipt.checks.installerSizeBytes.status, "passed")
  for (const key of ["exeProbes", "upgradeNMinus1ToN", "rollbackNToNMinus1", "coldStartMs", "idleRamBytes",
    "cargoAudit", "npmAudit", "freeDiskBytes", "guardRegressions"]) assert.equal(receipt.checks[key].status, "pending", key)
  assert.equal(receipt.checks.exeProbes.required["Treapta 2"].status, "pending")
})

test("a passing host and guest attempt leaves the required EXE probes pending", t => {
  const f = fixture(t)
  const b = bench(f.directory)
  b.save()
  const result = f.run(b)
  assert.equal(result.status, 0, result.stderr)
  const { checks } = readReceipt(f.output)
  assert.equal(checks.exeProbes.status, "pending")
  assert.deepEqual(checks.exeProbes.firstLocalProject, {
    status: "passed", scenario: scenarioName, attempts: 1, installerSha256: sha256,
  })
  assert.deepEqual(checks.exeProbes.required, {
    "Lant-Rapid": { status: "pending" },
    D42: { status: "pending" },
    "Treapta 2": { status: "pending" },
    K1: { status: "pending" },
    K2: { status: "pending" },
    K3: { status: "pending" },
    K4: { status: "pending" },
  })
  assert.equal(checks.rollbackNToNMinus1.status, "pending")
})

test("the bench execution witness binds the exact guest launch while upgrade and rollback stay pending", t => {
  const f = fixture(t)
  const b = bench(f.directory)
  const execution = addBenchExecution(b)
  b.save()
  const run = f.run(b)
  assert.equal(run.status, 0, run.stderr)
  const { checks } = readReceipt(f.output)
  assert.deepEqual(checks.exeProbes.firstLocalProject.installerExecutions, [{
    ...execution, setupSha256: sha256, installedExecutableSha256: "b".repeat(64),
  }])
  assert.deepEqual(checks.upgradeNMinus1ToN, { status: "pending" })
  assert.deepEqual(checks.rollbackNToNMinus1, { status: "pending" })
})

test("bench reopen performance records the exact restarted shell after verified installation", t => {
  const f = fixture(t)
  f.build.buildLabel = "stable-abcdef1"
  const b = bench(f.directory)
  const performance = addBenchReopen(b)
  b.save()
  performance.save()
  const run = f.run(b)
  assert.equal(run.status, 0, run.stderr)
  const { checks } = readReceipt(f.output)
  assert.equal(checks.exeProbes.firstLocalProject.status, "passed")
  const { schema, ...row } = performance.observation
  assert.deepEqual(checks.reopenPerformance, { status: "measured", attempts: [{
    ...row, installerSha256: sha256, executableSha256: "b".repeat(64),
  }] })
  assert.equal(checks.coldStartMs.status, "pending")
  assert.equal(checks.idleRamBytes.status, "pending")
})

test("bench two-installer upgrade binds the exact attempts, both payloads and the restored draft", t => {
  const f = fixture(t)
  const b = upgradeBench(f.directory)
  b.save()
  const run = f.run(b)
  assert.equal(run.status, 0, run.stderr)
  const { checks } = readReceipt(f.output)
  assert.deepEqual(checks.upgradeNMinus1ToN, {
    status: "passed", scenario: "upgrade-draft", source: "windows-sandbox", previousVersion: "1.1.77+2", version: "1.1.77+12",
    previousInstallerSha256: b.previousHash, installerSha256: sha256,
    previousExecutableSha256: b.previousExecutableSha256, executableSha256: b.executableSha256,
    attempts: [{ attemptId: b.guest.attemptId, journalSha256: "d".repeat(64) }], draftPreserved: true,
  })
  assert.deepEqual(checks.rollbackNToNMinus1, { status: "pending" })
  assert.equal(checks.exeProbes.status, "pending")
  assert.deepEqual(checks.exeProbes.firstLocalProject, { status: "pending" })
})

test("bench two-installer upgrade accepts the dotted NSIS build number for the same previous installer", t => {
  const f = fixture(t)
  const b = upgradeBench(f.directory)
  b.current.journal.newRecords[0] = "from=1.1.77.2"
  b.save()
  const run = f.run(b)
  assert.equal(run.status, 0, run.stderr)
  const { upgradeNMinus1ToN } = readReceipt(f.output).checks
  assert.equal(upgradeNMinus1ToN.status, "passed")
  assert.equal(upgradeNMinus1ToN.previousVersion, "1.1.77+2")
})

test("bench two-installer upgrade is pending after a blocked Sandbox attempt", t => {
  const f = fixture(t)
  const b = upgradeBench(f.directory)
  Object.assign(b.host, { status: "blocked", sandboxStarted: true })
  Object.assign(b.report.scenarios[0], { status: "blocked", complete: false, score: null, blocked: 1, passed: 0 })
  b.save({ guestResult: null })
  const run = f.run(b)
  assert.equal(run.status, 0, run.stderr)
  assert.equal(readReceipt(f.output).checks.upgradeNMinus1ToN.status, "pending")
})

test("bench two-installer upgrade stays pending without the artifact binding inputs", t => {
  const f = fixture(t)
  const b = upgradeBench(f.directory)
  b.save()
  const run = f.run({ summaryPath: b.summaryPath })
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(readReceipt(f.output).checks.upgradeNMinus1ToN, { status: "pending" })
})

for (const [label, mutate, reason] of [
  ["wrong previous installer bytes", b => writeFileSync(b.evidenceArgs[1], "different old setup"), "bench_upgrade_previous_artifact_mismatch"],
  ["a host without a Sandbox identity", b => { delete b.host.sandboxId }, "bench_upgrade_attempt_mismatch"],
  ["a prior installer borrowed from another guest", b => { b.guest.previousInstallerExecution.attemptId = "B".repeat(12) },
    "bench_execution_attempt_mismatch"],
  ["a different running executable", b => { b.current.installedExecutableSha256 = "f".repeat(64) }, "bench_upgrade_payload_mismatch"],
  ["a clean install", b => {
    b.current.journal = { change: "absent", beforeSha256: null, afterSha256: null, matchesLaunchedInstaller: false, newRecords: [] }
  }, "bench_upgrade_transition_mismatch"],
  ["a different dotted NSIS build number", b => { b.current.journal.newRecords[0] = "from=1.1.77.3" }, "bench_upgrade_transition_mismatch"],
  ["a draft from another attempt", b => {
    const file = path.join(b.guestDir, "draft-after.json")
    const row = JSON.parse(readFileSync(file, "utf8").slice(1))
    put(file, { ...row, composerValue: "BENCH-DRAFT-BBBBBBBBBBBB" })
  }, "bench_upgrade_draft_mismatch"],
]) {
  test("bench two-installer upgrade rejects " + label, t => {
    const f = fixture(t)
    const b = upgradeBench(f.directory)
    mutate(b)
    b.save()
    const run = f.run(b)
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, new RegExp(reason, "u"))
    const { checks } = readReceipt(f.output)
    assert.deepEqual(checks.upgradeNMinus1ToN, { status: "failed", reason })
    assert.deepEqual(checks.rollbackNToNMinus1, { status: "pending" })
  })
}

test("bench reopen performance stays pending without the native interactivity marker", t => {
  const f = fixture(t)
  f.build.buildLabel = "stable-abcdef1"
  const b = bench(f.directory)
  const performance = addBenchReopen(b)
  Object.assign(performance.observation, { status: "pending", reason: "studio-interactive-not-observed",
    interactiveEpochMs: null, studioInteractiveMs: null, idleSampledAtEpochMs: null, idleShellPrivateBytes: null })
  b.save()
  performance.save()
  const run = f.run(b)
  assert.equal(run.status, 0, run.stderr)
  const { reopenPerformance } = readReceipt(f.output).checks
  assert.equal(reopenPerformance.status, "pending")
  const [row] = reopenPerformance.attempts
  assert.equal(row.reason, "studio-interactive-not-observed")
  assert.equal(row.studioInteractiveMs, null)
  assert.equal(row.idleShellPrivateBytes, null)
})

test("bench reopen performance ignores a file absent from the verified guest evidence list", t => {
  const f = fixture(t)
  const b = bench(f.directory)
  const performance = addBenchReopen(b)
  b.guest.evidence.pop()
  b.save()
  performance.save()
  const run = f.run(b)
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(readReceipt(f.output).checks.reopenPerformance, { status: "pending" })
})

for (const [name, mutate, reason] of [
  ["another attempt", (_, row) => { row.attemptId = "D".repeat(12) }, "attempt_mismatch"],
  ["another installer", (_, row) => { row.installerSha256 = "d".repeat(64) }, "hash_mismatch"],
  ["another installed EXE", (_, row) => { row.executableSha256 = "d".repeat(64) }, "hash_mismatch"],
  ["no verified installer execution", b => { delete b.guest.installerExecution; delete b.host.installerExecution }, "attempt_mismatch"],
  ["another artifact version", (_, row) => { row.artifactVersion = "1.1.77-stable-abcdef2+12" }, "version_mismatch"],
  ["the prior process", (_, row) => { row.processId = 12072 }, "restart_mismatch"],
  ["a premature memory sample", (_, row) => { row.idleSampledAtEpochMs -= 1 }, "measurement_invalid"],
]) {
  test("bench reopen performance rejects " + name, t => {
    const f = fixture(t)
    f.build.buildLabel = "stable-abcdef1"
    const b = bench(f.directory)
    const performance = addBenchReopen(b)
    mutate(b, performance.observation)
    b.save()
    performance.save()
    const run = f.run(b)
    const code = "bench_reopen_performance_" + reason
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, new RegExp(code, "u"))
    const { checks } = readReceipt(f.output)
    assert.equal(checks.exeProbes.firstLocalProject.status, "passed")
    assert.deepEqual(checks.reopenPerformance, { status: "failed", reason: code })
  })
}

test("the bench execution witness retains the matched NSIS journal as an observation", t => {
  const f = fixture(t)
  const b = bench(f.directory)
  const launch = addBenchExecution(b)
  launch.journal = benchMatchedJournal(launch.process.id)
  b.save()
  const run = f.run(b)
  assert.equal(run.status, 0, run.stderr)
  const { checks } = readReceipt(f.output)
  assert.deepEqual(checks.exeProbes.firstLocalProject.installerExecutions[0].journal, launch.journal)
  assert.deepEqual(checks.upgradeNMinus1ToN, { status: "pending" })
  assert.deepEqual(checks.rollbackNToNMinus1, { status: "pending" })
})

test("the bench execution witness rejects duplicate process identity across distinct QA attempts", t => {
  const f = fixture(t)
  const b = bench(f.directory)
  addBenchExecution(b)
  const guest = structuredClone(b.guest)
  guest.attemptId = guest.installerExecution.attemptId = "B".repeat(12)
  const output = scenarioName + "/attempt-02/guest"
  const host = { ...b.host, ...guest, attempt: 2, output }
  const guestDirectory = path.join(path.dirname(b.summaryPath), output)
  mkdirSync(guestDirectory, { recursive: true })
  put(path.join(guestDirectory, "result.json"), guest)
  put(path.join(guestDirectory, "..", "host.json"), host)
  const scenario = b.report.scenarios[0]
  scenario.attempts.push(host)
  Object.assign(scenario, { planned: 2, attempted: 2, passed: 2, score: "2/2" })
  b.save()
  const run = f.run(b)
  assert.equal(run.status, 1, run.stderr)
  assert.deepEqual(readReceipt(f.output).checks.exeProbes.firstLocalProject,
    { status: "failed", reason: "bench_execution_attempt_mismatch" })
})

for (const [name, mutate, reason] of [
  ["a different setup hash", execution => { execution.setupSha256 = "e".repeat(64) }, "bench_execution_setup_hash_mismatch"],
  ["a malformed installed hash", execution => { execution.installedExecutableSha256 = "missing" }, "bench_execution_installed_hash_invalid"],
  ["a start preceding its request", execution => { execution.process.startedAtUtc = "2026-12-02T00:00:00.9900000Z" },
    "bench_execution_time_mismatch"],
  ["a sub-millisecond reversed launch", execution => { execution.process.observedAtUtc = "2026-12-02T00:00:01.0099999Z" },
    "bench_execution_time_mismatch"],
  ["an exit outside the measured install step", execution => { execution.exitObservedAtUtc = "2026-12-02T00:01:00.0000000Z" },
    "bench_execution_time_mismatch"],
  ["a journal from another process", execution => { execution.journal = benchMatchedJournal(13071) }, "bench_execution_journal_mismatch"],
  ["a journal for another target version", execution => {
    execution.journal = benchMatchedJournal(12071)
    execution.journal.newRecords[1] = "to=1.1.77+13"
  }, "bench_execution_journal_mismatch"],
  ["a journal present despite an absent transition", execution => { execution.journal.afterSha256 = "b".repeat(64) }, "bench_execution_journal_mismatch"],
  ["a claimed transition on an unchanged journal", execution => {
    execution.journal = { ...benchMatchedJournal(12071), change: "unchanged", afterSha256: "C".repeat(64) }
  }, "bench_execution_journal_mismatch"],
  ["a copied witness from another QA attempt", execution => { execution.attemptId = "B".repeat(12) }, "bench_execution_attempt_mismatch"],
  ["a witness missing from the host result", (execution, b) => { delete b.host.installerExecution }, "bench_execution_attempt_mismatch"],
  ["a different journal in the guest result", (execution, b) => {
    b.guest.installerExecution = { ...execution, journal: benchMatchedJournal(12071) }
  }, "bench_execution_attempt_mismatch"],
  ["a failed install step in the same result", (execution, b) => { b.guest.outsideAppSteps[0].detail.exitCode = 3 },
    "bench_execution_attempt_mismatch"],
]) {
  test("the bench execution witness rejects " + name, t => {
    const f = fixture(t)
    const b = bench(f.directory)
    const execution = addBenchExecution(b)
    mutate(execution, b)
    b.save()
    const run = f.run(b)
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, new RegExp(reason, "u"))
    assert.deepEqual(readReceipt(f.output).checks.exeProbes.firstLocalProject, { status: "failed", reason })
  })
}

for (const [name, mutate, expected] of [
  ["path", f => { f.build.installer.path = path.join(f.directory, "other", "fixture.exe") }, /build_installer_path_mismatch/u],
  ["SHA-512", f => { f.build.installer.sha512 = "other" }, /build_installer_sha512_mismatch/u],
  ["size", f => { f.build.installer.sizeBytes += 1 }, /build_installer_size_mismatch/u],
  ["commit", f => { f.build.commit = "2".repeat(40) }, /build_commit_mismatch/u],
]) {
  test("local receipt rejects a mismatched build " + name, t => {
    const f = fixture(t)
    mutate(f)
    const result = f.run()
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, expected)
    assert.equal(existsSync(f.output), false)
  })
}

for (const [name, mutate, reason] of [
  ["host hash", b => { b.report.installer.sha256 = "f".repeat(64) }, "bench_installer_hash_mismatch"],
  ["guest hash", b => { b.guest.installerSha256 = "f".repeat(64) }, "bench_guest_hash_mismatch"],
  ["attempt ID", b => { b.guest.attemptId = "B".repeat(12) }, "bench_guest_attempt_mismatch"],
  ["guest path", b => { b.host.output = "../other/guest" }, "bench_attempt_path_mismatch"],
  ["guest status", b => { b.guest.status = "failed" }, "bench_guest_attempt_mismatch"],
  ["missing guest", () => ({ guestResult: null }), "bench_guest_result_missing"],
]) {
  test("local receipt rejects a QA mismatch in " + name, t => {
    const f = fixture(t)
    const b = bench(f.directory)
    b.save(mutate(b))
    const result = f.run(b)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, new RegExp(reason, "u"))
    const { exeProbes } = readReceipt(f.output).checks
    assert.equal(exeProbes.status, "failed")
    assert.deepEqual(exeProbes.firstLocalProject, { status: "failed", reason })
  })
}

test("a matching behavioral QA failure is recorded as failed", t => {
  const f = fixture(t)
  const b = bench(f.directory)
  b.guest.status = b.host.status = "failed"
  b.guest.survived = b.host.survived = false
  Object.assign(b.report.scenarios[0], { status: "failed", score: "0/1", passed: 0, failed: 1 })
  b.save()
  const result = f.run(b)
  assert.equal(result.status, 1, result.stderr)
  assert.equal(readReceipt(f.output).checks.exeProbes.status, "failed")
})

test("a preflight bench summary with no staged installer stays pending", t => {
  const f = fixture(t)
  const b = bench(f.directory)
  b.report.installer.sha256 = b.report.installer.fileVersion = null
  Object.assign(b.host, { status: "not-run", output: null })
  Object.assign(b.report.scenarios[0], { status: "blocked", score: null, complete: false, attempted: 0, passed: 0, notRun: 1 })
  b.save({ guestResult: null })
  const result = f.run(b)
  assert.equal(result.status, 0, result.stderr)
  const { exeProbes } = readReceipt(f.output).checks
  assert.equal(exeProbes.status, "pending")
  assert.equal(exeProbes.firstLocalProject.status, "pending")
})

test("a supplied hash mismatch fails even without a first-local-project scenario", t => {
  const f = fixture(t)
  const b = bench(f.directory)
  b.report.installer.sha256 = "f".repeat(64)
  b.report.scenarios = []
  b.save()
  const result = f.run(b)
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /bench_installer_hash_mismatch/u)
  assert.equal(readReceipt(f.output).checks.exeProbes.status, "failed")
})

test("Treapta 2 accepts one exact successful candidate round and preserves other pending probes", t => {
  const f = fixture(t)
  const d = drumZi(f.directory)
  d.save()
  const run = f.run(d)
  assert.equal(run.status, 0, run.stderr)
  const { exeProbes } = readReceipt(f.output).checks
  assert.equal(exeProbes.status, "pending")
  assert.equal(exeProbes.required.D42.status, "pending")
  assert.deepEqual(exeProbes.required["Treapta 2"], {
    status: "passed", installerSha256: sha256, testRevision: commit, rounds: 1,
    steps: ["T2a", "T2b", "T2c", "T2d", "T2e"], requestBudget: { status: "pending" },
  })
})

for (const [name, mutate, reason] of [
  ["wrong installer hash", d => { d.result.instalatorSha256 = "f".repeat(64) }, "treapta2_installer_hash_mismatch"],
  ["wrong build version", d => { d.result.versiune = "1.1.77.11" }, "treapta2_installer_version_mismatch"],
  ["wrong test revision", d => { d.result.testeRevizie = "2".repeat(40) }, "treapta2_test_revision_mismatch"],
  ["defect receipt", d => { d.result.fel = "defect-T2a-treapta2" }, "treapta2_receipt_invalid"],
  ["multiple rounds", d => { d.result.runde = 2 }, "treapta2_receipt_invalid"],
  ["duplicate row", d => { d.result.pasi[1] = d.result.pasi[0] }, "treapta2_rows_invalid"],
  ["missing row", d => { d.result.pasi.pop() }, "treapta2_rows_invalid"],
  ["defect row", d => { d.result.pasi[0].defect = "T2a" }, "treapta2_rows_invalid"],
  ["different round", d => { d.result.pasi[0].runda = 2 }, "treapta2_rows_invalid"],
  ["false green for skipped rows", d => { d.result.pasi[0].sarit = "bugetul de 0 cereri reale e folosit" }, "treapta2_step_failed_T2a"],
  ["false green for red row", d => { d.result.pasi[0].ok = false }, "treapta2_step_failed_T2a"],
  ["red verdict", d => { d.result.verdict.T2c = "ROSU (0 din 1)" }, "treapta2_step_failed_T2c"],
  ["different candidate output", d => d.result.pasi.map(row => ({ ...row, sec: 2 })), "treapta2_candidate_rows_mismatch"],
  ["absent candidate output for claimed green", () => null, "treapta2_candidate_rows_missing"],
]) {
  test("Treapta 2 rejects " + name, t => {
    const f = fixture(t)
    const d = drumZi(f.directory)
    d.save(mutate(d))
    const run = f.run(d)
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, new RegExp(reason, "u"))
    const { exeProbes } = readReceipt(f.output).checks
    assert.equal(exeProbes.status, "failed")
    assert.deepEqual(exeProbes.required["Treapta 2"], { status: "failed", reason })
  })
}

test("Lant-Rapid accepts the exact approved campaign and leaves rollback and request budget pending", t => {
  assert.equal(createHash("sha256").update(approvedList).digest("hex"), approvedListSha256)
  const f = fixture(t)
  const lane = lantRapid(f.directory)
  lane.save()
  const run = f.run(lane)
  assert.equal(run.status, 0, run.stderr)
  const { checks } = readReceipt(f.output)
  assert.equal(checks.exeProbes.status, "pending")
  assert.equal(checks.rollbackNToNMinus1.status, "pending")
  assert.deepEqual(checks.exeProbes.required["Lant-Rapid"], {
    status: "passed", installerSha256: sha256, packagedExecutableSha256, testRevision: commit,
    listSha256: approvedListSha256, runs: ["d02", "d17", "d19", "d20", "d21", "d22", "d41"],
    requestBudget: { status: "pending" },
  })
})

for (const [name, mutate, reason] of [
  ["a shortened list even when its hash matches the marker", lane => {
    const shortened = approvedList.replace(/d41 \|[^\r]+\r\n/u, "")
    lane.marker.listSha256 = createHash("sha256").update(shortened).digest("hex")
    return shortened
  }, "lant_rapid_list_not_approved"],
  ["a wrong marker installer hash", lane => { lane.marker.installerSha256 = "f".repeat(64) }, "lant_rapid_marker_installer_mismatch"],
  ["a different setup in the verified kit", lane => { lane.kit.sha256 = "f".repeat(64) }, "lant_rapid_kit_mismatch"],
  ["a different tested executable", lane => { lane.runs[0].identity.sha256 = "f".repeat(64) }, "lant_rapid_run_mismatch_d02"],
  ["a dirty test checkout", lane => { lane.marker.probeCodeClean = false }, "lant_rapid_marker_checkout_mismatch"],
  ["a different test revision in a single run", lane => { lane.runs[0].identity.testRevision = "2".repeat(40) }, "lant_rapid_run_mismatch_d02"],
  ["a different spec file", lane => { lane.runs[0].identity.file = "drum-03.spec.ts" }, "lant_rapid_run_mismatch_d02"],
  ["a different journey filter", lane => { lane.runs[0].identity.filter = "." }, "lant_rapid_run_mismatch_d02"],
  ["a reported journey outside the approved filter", lane => { lane.runs[0].report.suites[0].specs[0].title = "D02 (Codex)" },
    "lant_rapid_run_report_mismatch_d02"],
  ["an out of order run", lane => { lane.runs[1].identity.startedUtc = lane.runs[0].identity.startedUtc }, "lant_rapid_run_order_mismatch_d17"],
  ["missing coverage", lane => { lane.runs.pop() }, "lant_rapid_campaign_coverage_mismatch"],
  ["a report from another attempt", lane => { lane.runs[0].report.stats.startTime = lane.runs[1].report.stats.startTime },
    "lant_rapid_run_report_mismatch_d02"],
  ["a failed canonical verdict", lane => { lane.runs[0].report.suites[0].specs[0].tests[0].results[0].status = "failed" },
    "lant_rapid_campaign_failed"],
]) {
  test("Lant-Rapid rejects " + name, t => {
    const f = fixture(t)
    const lane = lantRapid(f.directory)
    lane.save(mutate(lane))
    const run = f.run(lane)
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, new RegExp(reason, "u"))
    const { checks } = readReceipt(f.output)
    assert.equal(checks.exeProbes.status, "failed")
    assert.deepEqual(checks.exeProbes.required["Lant-Rapid"], { status: "failed", reason })
    assert.equal(checks.rollbackNToNMinus1.status, "pending")
  })
}

test("D42 accepts only the ordinary Codex round with measured 0 to 1 runs", t => {
  const f = fixture(t)
  const d = d42(f.directory)
  const testRevision = "2".repeat(40)
  d.identity.testRevision = testRevision
  d.evidenceArgs.push("--d42-test-revision", testRevision)
  d.save()
  const run = f.run(d)
  assert.equal(run.status, 0, run.stderr)
  const { checks } = readReceipt(f.output)
  assert.equal(checks.exeProbes.status, "pending")
  assert.deepEqual(checks.exeProbes.required.D42, {
    status: "passed", case: "C (Codex)", installerSha256: sha256, packagedExecutableSha256,
    testRevision, runsBeforeRetry: 0, runsAfterRetry: 1, requestBudget: { status: "pending" },
  })
})

test("D42 uses the verified build commit when no separate test revision is supplied", t => {
  const f = fixture(t)
  const d = d42(f.directory)
  d.save()
  const run = f.run(d)
  assert.equal(run.status, 0, run.stderr)
  assert.equal(readReceipt(f.output).checks.exeProbes.required.D42.testRevision, commit)
})

function updateObservation(attempt, type, update) {
  const annotation = attempt.annotations.find(row => row.type === type)
  const parsed = JSON.parse(annotation.description)
  update(parsed)
  annotation.description = JSON.stringify(parsed)
}

test("K1 binds five closed files on the same Codex answer to the installer", t => {
  const f = fixture(t)
  const k = k1Evidence(f.directory)
  k.save()
  const run = f.run(k)
  assert.equal(run.status, 0, run.stderr)
  const { exeProbes } = readReceipt(f.output).checks
  assert.equal(exeProbes.status, "pending")
  assert.equal(exeProbes.required.K2.status, "pending")
  assert.deepEqual(exeProbes.required.K1, {
    status: "passed", installerSha256: sha256, packagedExecutableSha256, testRevision: k1TestRevision,
    harness: "codex", submissionCount: 1, closedFiles: ["unu.txt", "doi.txt", "trei.txt", "patru.txt", "cinci.txt"],
    captureSha256: k4PngHash,
  })
})

for (const [name, change, reason] of [
  ["the wrong packaged EXE", k => { k.witness.launch.exeSha256 = "e".repeat(64) }, "k1_executable_mismatch"],
  ["the wrong installer kit", k => { k.kit.sha256 = "e".repeat(64) }, "k1_kit_mismatch"],
  ["a checkout stamp after this attempt", k => { k.witness.checkout.after.checkedAt += 1000 }, "k1_attempt_mismatch"],
  ["a non-Codex turn", k => { k.witness.turn.harness = "claude" }, "k1_turn_mismatch"],
  ["an unfinished turn", k => { k.witness.turn.status = "running" }, "k1_turn_mismatch"],
  ["two submissions", k => { k.witness.turn.submissionCount = 2 }, "k1_turn_mismatch"],
  ["a second run", k => { k.witness.turn.historyAfter.push("unintended") }, "k1_turn_mismatch"],
  ["an answer from another run", k => { k.witness.turn.responseId = "message:desktop-run-assistant:another" }, "k1_turn_mismatch"],
  ["one row from another answer", k => { k.witness.turn.rows[4].responseId = "message:other-answer" }, "k1_rows_mismatch"],
  ["an open row", k => { k.witness.turn.rows[2].open = true }, "k1_rows_mismatch"],
  ["a missing row", k => { k.witness.turn.rows.pop() }, "k1_rows_mismatch"],
  ["an extra row", k => { k.witness.turn.rows.push({ ...k.witness.turn.rows[0], file: "six.txt" }) }, "k1_rows_mismatch"],
  ["a duplicate row", k => { k.witness.turn.rows[3].file = "unu.txt" }, "k1_rows_mismatch"],
  ["a path with only a matching basename", k => { k.witness.turn.rows[3].file = "other/patru.txt" }, "k1_rows_mismatch"],
  ["an invalid screenshot", k => { k.frame.bytes = Buffer.from("not a PNG") }, "k1_capture_invalid_png"],
  ["a capture mismatch", k => { k.witness.capture.sha256 = "e".repeat(64) }, "k1_capture_hash_mismatch"],
  ["a passing step from another scenario", k => { k.steps[1].nume = "Different case" }, "k1_witness_invalid"],
  ["a revision outside this repository's history", fromAnotherHistory, "k1_test_revision_untrusted"],
  ["a retry", k => { k.result.retry = 1 }, "k1_run_failed"],
]) {
  test("K1 rejects " + name, t => {
    const f = fixture(t)
    const k = k1Evidence(f.directory)
    change(k)
    k.save()
    const run = f.run(k)
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, new RegExp(reason, "u"))
    const { exeProbes } = readReceipt(f.output).checks
    assert.equal(exeProbes.status, "failed")
    assert.deepEqual(exeProbes.required.K1, { status: "failed", reason })
  })
}

test("K2 binds Git and Browser captures to the verified installer and the first isolated attempt", t => {
  const f = fixture(t)
  const k = k2Evidence(f.directory)
  k.save()
  const run = f.run(k)
  assert.equal(run.status, 0, run.stderr)
  const { exeProbes } = readReceipt(f.output).checks
  assert.equal(exeProbes.status, "pending")
  assert.deepEqual(exeProbes.required.K2, {
    status: "passed", installerSha256: sha256, packagedExecutableSha256, testRevision: k2TestRevision,
    gitBranch: "k2-local", captureSha256: { git: k4PngHash, browser: k4PngHash },
  })
})

for (const [name, change, reason] of [
  ["a different executable", k => { k.witness.launch.exeSha256 = "e".repeat(64) }, "k2_executable_mismatch"],
  ["a stale checkout stamp", k => { k.witness.checkout.before.checkedAt -= 1000 }, "k2_attempt_mismatch"],
  ["a revision outside this repository's history", fromAnotherHistory, "k2_test_revision_untrusted"],
  ["a hidden toolbar", k => { k.witness.browser.toolbarVisible = false }, "k2_observation_mismatch"],
  ["a visible Git error", k => { k.witness.git.alerts = ["Git returned an error"] }, "k2_observation_mismatch"],
  ["a different Git branch", k => { k.witness.git.branch = "main" }, "k2_observation_mismatch"],
  ["a changed capture hash", k => { k.witness.captures.browser.sha256 = "f".repeat(64) }, "k2_capture_hash_mismatch"],
  ["a non-PNG capture", k => { k.frameBytes.git = Buffer.from("not a screenshot") }, "k2_capture_invalid_png"],
  ["a retry", k => { k.result.retry = 1 }, "k2_run_failed"],
]) {
  test("K2 rejects " + name, t => {
    const f = fixture(t)
    const k = k2Evidence(f.directory)
    change(k)
    k.save()
    const run = f.run(k)
    assert.equal(run.status, 1, run.stderr)
    const { exeProbes } = readReceipt(f.output).checks
    assert.equal(exeProbes.status, "failed")
    assert.deepEqual(exeProbes.required.K2, { status: "failed", reason })
  })
}

test("K4 binds both actual capture files to a clean revision and one passed offline attempt", t => {
  const f = fixture(t)
  const k = k4Evidence(f.directory)
  k.save()
  const run = f.run(k)
  assert.equal(run.status, 0, run.stderr)
  const { checks } = readReceipt(f.output)
  assert.equal(checks.exeProbes.status, "pending")
  assert.equal(checks.exeProbes.required.K1.status, "pending")
  assert.equal(checks.exeProbes.required.D42.status, "pending")
  assert.equal(checks.coldStartMs.status, "pending")
  assert.deepEqual(checks.exeProbes.required.K4, {
    status: "passed", networkBoundary: "application-proxy-cut", installerSha256: sha256, packagedExecutableSha256,
    testRevision: k4TestRevision, captureSha256: { startup: k4PngHash, conversation: k4PngHash },
    nativeHomeReadyAtEpochMs: {
      before: k.offline.before.pulse.homeReadyAtEpochMs, after: k.offline.after.pulse.homeReadyAtEpochMs,
    },
  })
})

test("K4 can pass with an owned ready pulse and an unknown native ready timestamp", t => {
  const f = fixture(t)
  const k = k4Evidence(f.directory)
  k.offline.after.pulse.homeReadyAtEpochMs = null
  k.save()
  const run = f.run(k)
  assert.equal(run.status, 0, run.stderr)
  const { K4 } = readReceipt(f.output).checks.exeProbes.required
  assert.equal(K4.status, "passed")
  assert.equal(K4.nativeHomeReadyAtEpochMs.after, null)
})

for (const [name, mutate, reason] of [
  ["a dirty test checkout", k => { k.offline.checkout.before.clean = false }, "k4_checkout_mismatch"],
  ["a changed checkout revision", k => { k.offline.checkout.after.commit = "2".repeat(40) }, "k4_checkout_mismatch"],
  ["a revision outside this repository's history", k => {
    const revision = unrelatedRevision
    k.evidenceArgs[k.evidenceArgs.length - 1] = k.offline.checkout.before.commit = k.offline.checkout.after.commit = revision
  }, "k4_test_revision_untrusted"],
  ["source stamps from another attempt", k => { k.offline.checkout.before.checkedAt -= 5000 }, "k4_attempt_mismatch"],
  ["a stale native ready timestamp", k => { k.offline.after.pulse.homeReadyAtEpochMs = k.offline.before.startedAt },
    "k4_ready_mismatch"],
  ["the wrong reported build", k => { k.offline.before.pulse.version = "1.1.77.11" }, "k4_ready_mismatch"],
  ["a stale ready pulse", k => { k.offline.after.pulse.runId = k.offline.before.pulse.runId }, "k4_ready_mismatch"],
  ["a different selected conversation", k => {
    k.offline.after.selection.conversationId = k.offline.after.selection.sidebarConversationId = "other-conversation"
  }, "k4_selection_mismatch"],
  ["a different verified payload", k => { k.kit.packagedExecutableSha256 = "e".repeat(64) }, "k4_executable_mismatch"],
  ["a capture outside the run directory", k => { k.offline.captureDirectory = "dovezi/.." }, "k4_capture_path_mismatch"],
  ["non-PNG capture bytes", k => { k.captures[0] = Buffer.from("plain text") }, "k4_capture_invalid_png"],
  ["a capture without image data even with a matching digest", k => {
    k.captures[0] = Buffer.concat([k4Png.subarray(0, 33), k4Png.subarray(-12)])
    k.offline.captures.startup.sha256 = createHash("sha256").update(k.captures[0]).digest("hex")
  }, "k4_capture_invalid_png"],
  ["a changed capture digest", k => { k.offline.captures.startup.sha256 = "f".repeat(64) }, "k4_capture_hash_mismatch"],
  ["a retry", k => { k.result.retry = 1 }, "k4_run_failed"],
  ["a claim of whole-system offline", k => { k.offline.networkBoundary = "system-offline" }, "k4_proxy_scope_mismatch"],
]) {
  test("K4 rejects " + name, t => {
    const f = fixture(t)
    const k = k4Evidence(f.directory)
    mutate(k)
    k.save()
    const run = f.run(k)
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, new RegExp(reason, "u"))
    const { exeProbes } = readReceipt(f.output).checks
    assert.equal(exeProbes.status, "failed")
    assert.deepEqual(exeProbes.required.K4, { status: "failed", reason })
  })
}

for (const [name, mutate, reason] of [
  ["a kit from a different installer", d => { d.kit.sha256 = "f".repeat(64) }, "d42_kit_mismatch"],
  ["a run on a different executable", d => { d.identity.sha256 = "f".repeat(64) }, "d42_run_identity_mismatch"],
  ["a different build commit", d => { d.identity.buildCommit = "2".repeat(40) }, "d42_run_identity_mismatch"],
  ["an unpinned test revision", d => { d.identity.testRevision = "2".repeat(40) }, "d42_test_revision_mismatch"],
  ["a shortened expected revision", d => { d.evidenceArgs.push("--d42-test-revision", commit.slice(0, 12)) }, "d42_test_revision_invalid"],
  ["the dictation filter", d => { d.identity.filter = "D42 A " }, "d42_run_identity_mismatch"],
  ["the dictation title", d => { d.spec.title = "D42 A Trimite apăsat cât dictarea e pornită (Codex)" }, "d42_case_mismatch"],
  ["another provider", d => { d.spec.title = d.spec.title.replace("(Codex)", "(Claude)") }, "d42_case_mismatch"],
  ["a failed result", d => { d.verdict.status = "failed" }, "d42_run_failed"],
  ["a harness retry", d => { d.verdict.retry = 1 }, "d42_run_failed"],
  ["a different attempt window", d => { d.verdict.startTime = "2026-12-02T00:01:00Z" }, "d42_attempt_mismatch"],
  ["an annotation on the test instead of the actual result", d => {
    d.testCase.annotations = d.verdict.annotations
    d.verdict.annotations = [d.verdict.annotations[0]]
  }, "d42_observations_missing"],
  ["multiple initial or final observations", d => { d.verdict.annotations.push(d.verdict.annotations[3]) },
    "d42_observations_missing"],
  ["one initial run", d => updateObservation(d.verdict, "dupa-cadere", row => { row.ture = ["other"] }),
    "d42_observations_mismatch"],
  ["two final runs", d => updateObservation(d.verdict, "dupa-retrimitere", row => { row.final.ture = ["a", "b"] }),
    "d42_observations_mismatch"],
  ["steps with a red annotation", d => { d.verdict.annotations[0].description = '{"ok":false}' },
    "d42_observations_mismatch"],
]) {
  test("D42 rejects " + name, t => {
    const f = fixture(t)
    const d = d42(f.directory)
    mutate(d)
    d.save()
    const run = f.run(d)
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, new RegExp(reason, "u"))
    const { exeProbes } = readReceipt(f.output).checks
    assert.equal(exeProbes.status, "failed")
    assert.deepEqual(exeProbes.required.D42, { status: "failed", reason })
  })
}
