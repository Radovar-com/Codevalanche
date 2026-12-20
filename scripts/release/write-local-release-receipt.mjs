import { createHash, randomUUID } from "node:crypto"
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { isDeepStrictEqual, parseArgs } from "node:util"
import { crc32 } from "node:zlib"
import { judecaRularea } from "../../teste/drumuri/poarta.mjs"
import { journeys, verdict } from "../../teste/drumuri/rezultat.mjs"
import {
  capturePngReceipt, isTrustedCaptureRevision, k1CaptureName, k1Files, k1ResponseId, k1Steps, k1Title,
  k2Branch, k2CaptureNames, k2Title,
} from "../../teste/sabotaj/installer-capture-witness.ts"
import { k3CaptureName, k3SchedulerTenant, k3Steps, k3Title, postQuitResumeWitness } from "../../teste/sabotaj/k3-restart-sweeps.ts"
import { isTrustedK4Revision, k4CaptureName, k4OfflineWitness, k4Title } from "../../teste/sabotaj/k4-offline-witness.ts"
import { assertCodevalancheDesktopTauriBuildReceiptInstaller } from "../codevalanche-desktop-tauri-release-binding.mjs"
import { canonicalCodevalancheDesktopVersion, compareCodevalancheDesktopReleaseNumbers, composeCodevalancheDesktopArtifactVersion,
  displayCodevalancheDesktopVersion, parseCodevalancheDesktopVersion } from "../codevalanche-desktop-version.mjs"
import { installerHashes, plainFile } from "./installer-file-identity.mjs"
import { checkGuestInstallerExecution } from "./installer-guest-execution.mjs"

const scenarioName = "first-local-project"
const upgradeScenarioName = "upgrade-draft"
const treapta2Steps = ["T2a", "T2b", "T2c", "T2d", "T2e"]
const d42File = "drum-42-trimite-o-data.spec.ts"
const d42Title = "D42 C Cererea de trimitere nu ajunge la motor, apoi retrimiți (Codex)"
const firstK1Capture = "0ba001c4ea7fc6981b763b3645bc1d06bca33798"
const firstIndependentK2 = "fa794a294915b4bf05e371fffca8f5d77d80fd7d"
const firstK3Scheduler = "b50a54af1da029a54684e51ec08a313f36ed01a6"
// The approved LANT-RAPID-25n/proba-scurta.txt, including its original line endings.
const lantRapidListSha256 = "a081405e7a746da205ff2c08d42de828a461c04b0849d3ffbef7bce86e6d9150"
const behavioralStatuses = ["passed", "failed"]
const attemptStatuses = [...behavioralStatuses, "blocked", "not-run"]
const pending = { status: "pending" }
const reopenEvidenceName = "reopen-performance.json"

function requireEvidence(condition, code) {
  if (!condition) throw new Error(code)
}

const evidenceText = bytes => bytes.toString("utf8").replace(/^\uFEFF/u, "")

function readEvidence(file, label, parse = bytes => JSON.parse(evidenceText(bytes))) {
  try {
    plainFile(file)
    return parse(readFileSync(file))
  } catch (error) {
    throw new Error(label + (error.code === "ENOENT" ? "_missing" : "_invalid"))
  }
}

function matchesHash(value, { sha256 }) {
  return typeof value === "string" && value.toLowerCase() === sha256
}

function matchesVersion(value, version) {
  return value === version || value === displayCodevalancheDesktopVersion(version)
}

function readBenchAttempt(summaryFile, scenario, index, hostRow) {
  const attempt = index + 1
  const name = "attempt-" + String(attempt).padStart(2, "0")
  const directory = path.join(path.dirname(summaryFile), scenario, name)
  requireEvidence(hostRow?.output === (hostRow?.status === "not-run" ? null : scenario + "/" + name + "/guest"),
    "bench_attempt_path_mismatch")
  const host = readEvidence(path.join(directory, "host.json"), "bench_host_result")
  requireEvidence(hostRow.scenario === scenario && hostRow.attempt === attempt
    && attemptStatuses.includes(hostRow.status) && isDeepStrictEqual(hostRow, host), "bench_host_attempt_mismatch")
  return { directory, host }
}

function checkGuest(directory, host, installer, version, seen) {
  requireEvidence(matchesHash(host.installerSha256, installer), "bench_host_hash_mismatch")
  requireEvidence(host.sandboxStarted === true && host.cleanupFailed === false
    && typeof host.attemptId === "string" && /^[A-F0-9]{12}$/u.test(host.attemptId)
    && !seen.has(host.attemptId) && host.version === version, "bench_host_attempt_mismatch")
  seen.add(host.attemptId)

  const guest = readEvidence(path.join(directory, "guest", "result.json"), "bench_guest_result")
  requireEvidence(matchesHash(guest?.installerSha256, installer), "bench_guest_hash_mismatch")
  requireEvidence(guest.scenario === host.scenario && guest.status === host.status && guest.attemptId === host.attemptId
    && guest.version === host.version && guest.survived === host.survived
    && Array.isArray(guest.steps) && guest.steps.length > 0 && isDeepStrictEqual(guest.steps, host.steps)
    && Array.isArray(guest.evidence) && guest.evidence.length > 0 && isDeepStrictEqual(guest.evidence, host.evidence)
    && (guest.status !== "passed" || guest.survived === true), "bench_guest_attempt_mismatch")
  return { guest, execution: checkGuestInstallerExecution(guest, host, installer) }
}

function checkGuestReopenPerformance(file, guest, host, execution, expectedArtifactVersion) {
  const observation = readEvidence(file, "bench_reopen_performance")
  const { status, reason, launchKind, attemptId, artifactVersion, processId, startedEpochMs,
    interactiveEpochMs, studioInteractiveMs, idleSampledAtEpochMs, idleShellPrivateBytes } = observation ?? {}
  const missedInteractive = reason === "studio-interactive-not-observed"
  const missedIdle = reason === "idle-shell-sample-not-observed"
  requireEvidence(observation?.schema === "codevalanche.windows-sandbox.reopen-performance@1"
    && launchKind === "process-cold-restored-project"
    && (status === "measured" && reason === null || status === "pending" && (missedInteractive || missedIdle)),
  "bench_reopen_performance_invalid")
  requireEvidence(execution && attemptId === guest.attemptId && attemptId === execution.attemptId,
    "bench_reopen_performance_attempt_mismatch")
  const { setupSha256, installedExecutableSha256 } = execution
  requireEvidence(matchesHash(observation.installerSha256, { sha256: setupSha256 })
    && matchesHash(observation.executableSha256, { sha256: installedExecutableSha256 }), "bench_reopen_performance_hash_mismatch")
  requireEvidence(artifactVersion === expectedArtifactVersion, "bench_reopen_performance_version_mismatch")

  const restartSteps = result => Array.isArray(result.outsideAppSteps)
    ? result.outsideAppSteps.filter(step => step?.id === "restart") : []
  const restarted = restartSteps(guest)
  const [restart] = restarted
  requireEvidence(restarted.length === 1 && isDeepStrictEqual(restarted, restartSteps(host)) && restart.status === "passed"
    && Number.isSafeInteger(processId) && processId > 0 && processId === restart.detail?.restartedProcessId
    && Number.isSafeInteger(restart.detail.previousProcessId) && restart.detail.previousProcessId > 0
    && processId !== restart.detail.previousProcessId, "bench_reopen_performance_restart_mismatch")

  requireEvidence(Number.isSafeInteger(startedEpochMs) && startedEpochMs >= Date.parse(execution.exitObservedAtUtc)
    && (missedInteractive ? interactiveEpochMs === null && studioInteractiveMs === null
      : Number.isSafeInteger(interactiveEpochMs) && interactiveEpochMs >= startedEpochMs
        && Number.isFinite(studioInteractiveMs) && studioInteractiveMs > 0)
    && (status === "measured" ? Number.isSafeInteger(idleSampledAtEpochMs) && idleSampledAtEpochMs >= interactiveEpochMs + 30_000
      && Number.isSafeInteger(idleShellPrivateBytes) && idleShellPrivateBytes > 0
      : idleSampledAtEpochMs === null && idleShellPrivateBytes === null), "bench_reopen_performance_measurement_invalid")
  return { status, reason, launchKind, attemptId, artifactVersion, installerSha256: setupSha256,
    executableSha256: installedExecutableSha256, processId, startedEpochMs,
    interactiveEpochMs, studioInteractiveMs, idleSampledAtEpochMs, idleShellPrivateBytes }
}

function summarizeReopenPerformance(attempts, observed) {
  const failure = attempts.find(attempt => attempt.status === "failed")
  if (failure) return failure
  if (attempts.length === 0) return pending
  const measured = attempts.length === observed && attempts.every(attempt => attempt.status === "measured")
  return { status: measured ? "measured" : "pending", attempts }
}

function checkBench(summaryFile, installer, build) {
  const summary = readEvidence(summaryFile, "bench_summary")
  requireEvidence(summary?.installer?.name === installer.fileName, "bench_installer_name_mismatch")
  const stagedHash = summary.installer.sha256
  const stagedVersion = summary.installer.fileVersion
  if (stagedHash !== null) {
    requireEvidence(matchesHash(stagedHash, installer), "bench_installer_hash_mismatch")
    requireEvidence(matchesVersion(stagedVersion, build.version), "bench_installer_version_mismatch")
  }
  requireEvidence(Array.isArray(summary.scenarios), "bench_summary_invalid")
  const scenarios = summary.scenarios.filter(row => row?.scenario === scenarioName)
  if (scenarios.length === 0) return pending
  const [scenario] = scenarios
  requireEvidence(scenarios.length === 1 && Array.isArray(scenario.attempts)
    && attemptStatuses.includes(scenario.status) && scenario.planned === scenario.attempts.length, "bench_scenario_invalid")

  const outcomes = { passed: 0, failed: 0, blocked: 0, "not-run": 0 }
  const seen = new Set()
  const installerExecutions = []
  const reopenAttempts = []
  const artifactVersion = composeCodevalancheDesktopArtifactVersion(build.version, build.buildLabel)
  for (const [index, hostRow] of scenario.attempts.entries()) {
    const { directory, host } = readBenchAttempt(summaryFile, scenarioName, index, hostRow)
    outcomes[host.status]++
    if (behavioralStatuses.includes(host.status)) {
      requireEvidence(stagedHash !== null, "bench_installer_hash_mismatch")
      const { guest, execution } = checkGuest(directory, host, installer, stagedVersion, seen)
      if (execution) {
        requireEvidence(!installerExecutions.some(previous => previous.process.id === execution.process.id
          && previous.process.startedAtUtc === execution.process.startedAtUtc), "bench_execution_attempt_mismatch")
        installerExecutions.push(execution)
      }
      if (guest.status === "passed" && guest.evidence.includes(reopenEvidenceName)) {
        reopenAttempts.push(checkOptionalEvidence(path.join(directory, "guest", reopenEvidenceName),
          file => checkGuestReopenPerformance(file, guest, host, execution, artifactVersion)))
      }
    }
  }

  const observed = outcomes.passed + outcomes.failed
  const expected = outcomes.failed > 0 ? "failed"
    : outcomes.blocked > 0 || outcomes["not-run"] > 0 ? "blocked"
      : outcomes.passed > 0 ? "passed" : "not-run"
  requireEvidence(scenario.status === expected && scenario.passed === outcomes.passed && scenario.failed === outcomes.failed
    && scenario.blocked === outcomes.blocked && scenario.notRun === outcomes["not-run"], "bench_status_mismatch")
  if (expected !== "passed") {
    if (outcomes.failed || outcomes.blocked) return { status: "failed", reason: "bench_" + expected }
    return pending
  }
  requireEvidence(scenario.complete === true && scenario.attempted === observed
    && scenario.score === observed + "/" + observed, "bench_status_mismatch")
  return { status: "passed", scenario: scenarioName, attempts: observed, installerSha256: installer.sha256,
    ...(installerExecutions.length ? { installerExecutions } : {}),
    reopenPerformance: summarizeReopenPerformance(reopenAttempts, observed) }
}

function checkUpgradeDraft(directory, guest, oldPid, newPid) {
  const project = "BENCH-PROJECT-" + guest.attemptId
  const draft = "BENCH-DRAFT-" + guest.attemptId
  const steps = ["select-project-conversation", "type-unsent-draft", "wait-for-draft-save", "verify-restored-draft"]
  requireEvidence(guest.projectMarker === project && guest.draftMarker === draft
    && steps.every(id => guest.steps.filter(step => step?.id === id && step.status === "passed").length === 1),
  "bench_upgrade_draft_mismatch")
  for (const [name, processId] of [["draft-before.json", oldPid], ["draft-after.json", newPid]]) {
    requireEvidence(guest.evidence.includes(name), "bench_upgrade_draft_mismatch")
    const row = readEvidence(path.join(directory, "guest", name), "bench_upgrade_draft")
    requireEvidence(row?.processId === processId && row.project === project && row.conversationKey === project + "/draft-new"
      && row.studioLoaded === true && row.projectPresent === true && row.projectSelected === true
      && row.composerVisible === true && row.composerValue === draft, "bench_upgrade_draft_mismatch")
  }
}

function checkUpgradeGuest(directory, host, installer, previous, version, previousVersion, targetExecutable, seen) {
  const { guest, execution } = checkGuest(directory, host, installer, version, seen)
  const collectedGuest = { ...host }
  for (const key of ["attempt", "output", "sandboxStarted", "cleanupFailed", "sandboxId"]) delete collectedGuest[key]
  requireEvidence(isDeepStrictEqual(guest, collectedGuest) && matchesVersion(guest.previousVersion, previousVersion),
    "bench_upgrade_attempt_mismatch")
  const baseline = checkGuestInstallerExecution(guest, host, previous, { previous: true })
  requireEvidence(execution && baseline && baseline.process.id !== execution.process.id
    && baseline.exitObservedAtUtc <= execution.requestedAtUtc, "bench_upgrade_attempt_mismatch")
  requireEvidence(execution.installedExecutableSha256 === targetExecutable
    && baseline.installedExecutableSha256 === previous.executableSha256, "bench_upgrade_payload_mismatch")
  const { journal } = execution
  const [from, , , , writing, committed] = journal.newRecords
  requireEvidence(journal.matchesLaunchedInstaller && journal.newRecords.length === 6
    && compareCodevalancheDesktopReleaseNumbers(canonicalCodevalancheDesktopVersion(from.slice(5)), previousVersion) === 0
    && writing === "writing" && committed === "committed", "bench_upgrade_transition_mismatch")

  const stepIds = ["install-previous", "launch", "close-before-upgrade", "install", "restart"]
  let lastEnd = 0
  const steps = stepIds.map(id => {
    const matches = guest.outsideAppSteps.filter(step => step?.id === id)
    const [step] = matches
    requireEvidence(matches.length === 1 && step.status === "passed" && Number.isSafeInteger(step.startMs)
      && Number.isSafeInteger(step.endMs) && step.startMs >= lastEnd && step.endMs >= step.startMs,
    "bench_upgrade_attempt_mismatch")
    lastEnd = step.endMs
    return step.detail
  })
  const [, launch, closed, , restart] = steps
  const oldPid = launch?.processId, newPid = restart?.restartedProcessId
  requireEvidence(Number.isSafeInteger(oldPid) && oldPid > 0 && Number.isSafeInteger(newPid) && newPid > 0 && newPid !== oldPid
    && closed?.processId === oldPid && restart.previousProcessId === oldPid
    && matchesHash(launch.executableSha256, { sha256: previous.executableSha256 })
    && matchesHash(restart.executableSha256, { sha256: targetExecutable }), "bench_upgrade_attempt_mismatch")
  checkUpgradeDraft(directory, guest, oldPid, newPid)
  return { attemptId: guest.attemptId, journalSha256: journal.afterSha256.toLowerCase() }
}

async function checkBenchUpgrade(summaryFile, installer, build, [previousPath, previousKitPath, targetKitPath]) {
  if (!previousPath && !previousKitPath && !targetKitPath) return pending
  try {
    requireEvidence(summaryFile && previousPath && previousKitPath && targetKitPath, "bench_upgrade_inputs_incomplete")
    requireEvidence(build.installIdentity === "production" && build.rehearsal === false && build.releaseBindable === true,
      "bench_upgrade_target_production_required")
    requireEvidence(path.extname(previousPath).toLowerCase() === ".exe", "bench_upgrade_previous_artifact_mismatch")
    const previous = { fileName: path.basename(previousPath), ...await installerHashes(previousPath) }
    const kit = readEvidence(previousKitPath, "bench_upgrade_previous_kit")
    requireEvidence(kit?.status === "verified" && typeof kit.installer === "string" && path.basename(kit.installer) === previous.fileName
      && typeof kit.source === "string" && /^[a-f0-9]{40}$/u.test(kit.source) && kit.bytes === previous.sizeBytes
      && kit.sha512 === previous.sha512 && matchesHash(kit.sha256, previous) && previous.sha256 !== installer.sha256
      && typeof kit.packagedExecutableSha256 === "string" && /^[a-f0-9]{64}$/iu.test(kit.packagedExecutableSha256),
    "bench_upgrade_previous_artifact_mismatch")
    previous.executableSha256 = kit.packagedExecutableSha256.toLowerCase()
    requireEvidence(typeof kit.version === "string" && parseCodevalancheDesktopVersion(kit.version)
      && compareCodevalancheDesktopReleaseNumbers(build.version, kit.version) > 0, "bench_upgrade_version_mismatch")
    const targetExecutable = readVerifiedPayloadHash(targetKitPath, installer, build, "bench_upgrade_target_kit")
    requireEvidence(previous.executableSha256 !== targetExecutable, "bench_upgrade_payload_mismatch")

    const summary = readEvidence(summaryFile, "bench_summary")
    requireEvidence(Array.isArray(summary?.scenarios), "bench_summary_invalid")
    const scenarios = summary.scenarios.filter(row => row?.scenario === upgradeScenarioName)
    if (scenarios.length === 0) return pending
    const [scenario] = scenarios
    requireEvidence(scenarios.length === 1 && Array.isArray(scenario.attempts) && scenario.planned === scenario.attempts.length
      && attemptStatuses.includes(scenario.status), "bench_upgrade_scenario_invalid")

    const { installer: staged, previousInstaller: stagedPrevious } = summary
    requireEvidence(staged?.name === installer.fileName && stagedPrevious?.name === previous.fileName
      && (staged.sha256 === null || matchesHash(staged.sha256, installer) && matchesVersion(staged.fileVersion, build.version))
      && (stagedPrevious.sha256 === null || matchesHash(stagedPrevious.sha256, previous)
        && matchesVersion(stagedPrevious.fileVersion, kit.version)), "bench_upgrade_staged_artifact_mismatch")
    const seen = new Set()
    const sandboxIds = new Set()
    const attempts = []
    const outcomes = { passed: 0, failed: 0, blocked: 0, "not-run": 0 }
    for (const [index, row] of scenario.attempts.entries()) {
      const { directory, host } = readBenchAttempt(summaryFile, upgradeScenarioName, index, row)
      outcomes[host.status]++
      if (host.status === "passed") {
        requireEvidence(staged.sha256 !== null && stagedPrevious.sha256 !== null, "bench_upgrade_staged_artifact_mismatch")
        const sandboxId = typeof host.sandboxId === "string" && host.sandboxId.toLowerCase()
        requireEvidence(sandboxId && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(sandboxId)
          && sandboxId !== "00000000-0000-0000-0000-000000000000" && !sandboxIds.has(sandboxId), "bench_upgrade_attempt_mismatch")
        sandboxIds.add(sandboxId)
        attempts.push(checkUpgradeGuest(directory, host, installer, previous, staged.fileVersion, kit.version, targetExecutable, seen))
      }
    }
    const expected = outcomes.failed > 0 ? "failed" : outcomes.blocked > 0 || outcomes["not-run"] > 0 ? "blocked"
      : outcomes.passed > 0 ? "passed" : "not-run"
    requireEvidence(scenario.status === expected && scenario.passed === outcomes.passed && scenario.failed === outcomes.failed
      && scenario.blocked === outcomes.blocked && scenario.notRun === outcomes["not-run"], "bench_upgrade_scenario_invalid")
    if (expected === "failed") return { status: "failed", reason: "bench_upgrade_failed" }
    if (expected !== "passed") return pending
    requireEvidence(scenario.complete === true && scenario.attempted === attempts.length
      && scenario.score === attempts.length + "/" + attempts.length, "bench_upgrade_scenario_invalid")
    return { status: "passed", scenario: upgradeScenarioName, source: "windows-sandbox", previousVersion: kit.version,
      version: build.version, previousInstallerSha256: previous.sha256, installerSha256: installer.sha256,
      previousExecutableSha256: previous.executableSha256, executableSha256: targetExecutable, attempts, draftPreserved: true }
  } catch (error) {
    return { status: "failed", reason: error.message }
  }
}

function checkTreapta2(file, installer, build) {
  const receipt = readEvidence(file, "treapta2_receipt")
  requireEvidence(receipt?.schema === "codevalanche-proba-drum-zi.v1"
    && receipt.fel === "candidata-treapta2" && receipt.runde === 1, "treapta2_receipt_invalid")
  requireEvidence(matchesHash(receipt.instalatorSha256, installer), "treapta2_installer_hash_mismatch")
  requireEvidence(matchesVersion(receipt.versiune, build.version), "treapta2_installer_version_mismatch")
  requireEvidence(receipt.testeRevizie === build.commit, "treapta2_test_revision_mismatch")

  const { pasi, verdict } = receipt
  requireEvidence(Array.isArray(pasi) && pasi.length === treapta2Steps.length && verdict
    && Object.keys(verdict).length === treapta2Steps.length, "treapta2_rows_invalid")
  const seen = new Set()
  for (const row of pasi) {
    const step = row?.pas
    requireEvidence(treapta2Steps.includes(step) && !seen.has(step) && row.runda === 1 && row.defect === null
      && typeof row.ok === "boolean" && typeof verdict[step] === "string", "treapta2_rows_invalid")
    seen.add(step)
    // The probe records budget skips as ok:true. They did not exercise the EXE.
    requireEvidence(row.ok && !Object.hasOwn(row, "sarit") && verdict[step] === "VERDE", "treapta2_step_failed_" + step)
  }

  // The runner copies this candidate's own rows into chitanta.json.
  const candidate = path.join(path.dirname(file), "candidata", "pasi.jsonl")
  const rawRows = readEvidence(candidate, "treapta2_candidate_rows",
    bytes => evidenceText(bytes).split(/\r?\n/u).filter(line => line.trim()).map(line => JSON.parse(line)))
  requireEvidence(isDeepStrictEqual(pasi, rawRows), "treapta2_candidate_rows_mismatch")

  return { status: "passed", installerSha256: installer.sha256, testRevision: build.commit, rounds: 1,
    steps: treapta2Steps, requestBudget: pending }
}

function readVerifiedPayloadHash(kitFile, installer, build, label) {
  const kit = readEvidence(kitFile, label)
  requireEvidence(kit?.status === "verified" && kit.source === build.commit && matchesVersion(kit.version, build.version)
    && kit.bytes === installer.sizeBytes && matchesHash(kit.sha256, installer)
    && typeof kit.packagedExecutableSha256 === "string" && /^[0-9a-f]{64}$/iu.test(kit.packagedExecutableSha256),
    label + "_mismatch")
  return kit.packagedExecutableSha256.toLowerCase()
}

function checkLantRapid(directory, kitFile, listFile, installer, build) {
  requireEvidence(directory && kitFile && listFile, "lant_rapid_inputs_incomplete")
  const list = readEvidence(listFile, "lant_rapid_list", bytes => bytes)
  requireEvidence(createHash("sha256").update(list).digest("hex") === lantRapidListSha256, "lant_rapid_list_not_approved")
  const shortList = evidenceText(list).split(/\r?\n/u).filter(line => !/^\s*(#|$)/u.test(line))
    .map(line => line.split(/\s\|/u).map(value => value.trim()))
  const ids = shortList.map(([id]) => id)
  const marker = readEvidence(path.join(directory, "proba-ok.json"), "lant_rapid_marker")
  requireEvidence(matchesHash(marker?.installerSha256, installer), "lant_rapid_marker_installer_mismatch")
  requireEvidence(marker.list === "proba-scurta.txt"
    && matchesHash(marker.listSha256, { sha256: lantRapidListSha256 }), "lant_rapid_marker_list_mismatch")
  const greenTime = Date.parse(marker.greenUtc)
  requireEvidence(marker.checkoutHead === build.commit && marker.probeCodeClean === true
    && Number.isFinite(greenTime), "lant_rapid_marker_checkout_mismatch")

  const packagedExecutableSha256 = readVerifiedPayloadHash(kitFile, installer, build, "lant_rapid_kit")

  const directories = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
  requireEvidence(isDeepStrictEqual(directories.sort(), [...ids].sort()), "lant_rapid_campaign_coverage_mismatch")
  let previousFinish = 0
  for (const [id, file, filter] of shortList) {
    const runFolder = path.join(directory, id)
    const run = readEvidence(path.join(runFolder, "identitate.json"), "lant_rapid_run_identity_" + id)
    requireEvidence(run?.id === id && run.file === file && run.filter === filter && run.mode === "candidate-copy"
      && run.profile === "clean" && run.buildCommit === build.commit && run.testRevision === marker.checkoutHead
      && matchesVersion(run.version, build.version) && matchesHash(run.sha256, { sha256: packagedExecutableSha256 }),
      "lant_rapid_run_mismatch_" + id)
    const started = Date.parse(run.startedUtc)
    const finished = Date.parse(run.finishedUtc)
    requireEvidence(previousFinish <= started && started <= finished && finished <= greenTime, "lant_rapid_run_order_mismatch_" + id)
    previousFinish = finished

    const report = readEvidence(path.join(runFolder, "playwright.json"), "lant_rapid_run_report_" + id)
    const reportStart = Date.parse(report?.stats?.startTime)
    const expectedTitle = new RegExp(filter, "u")
    requireEvidence(started <= reportStart && reportStart <= finished && Array.isArray(report.suites)
      && report.suites.length > 0 && report.suites.every(suite => suite?.file === file)
      && journeys(report).every(({ title }) => expectedTitle.test(title)), "lant_rapid_run_report_mismatch_" + id)
    requireEvidence(judecaRularea(runFolder).ok, "lant_rapid_campaign_failed")
  }
  return { status: "passed", installerSha256: installer.sha256, packagedExecutableSha256, testRevision: marker.checkoutHead,
    listSha256: lantRapidListSha256, runs: ids, requestBudget: pending }
}

function d42Observations(annotations) {
  requireEvidence(Array.isArray(annotations), "d42_observations_missing")
  const observations = annotations.filter(row => row?.type === "dupa-cadere" || row?.type === "dupa-retrimitere")
  const steps = annotations.filter(row => row?.type === "pas")
  requireEvidence(observations.length === 2 && observations[0].type === "dupa-cadere"
    && observations[1].type === "dupa-retrimitere" && steps.length === 3, "d42_observations_missing")
  try {
    return {
      before: JSON.parse(observations[0].description),
      after: JSON.parse(observations[1].description),
      stepsPassed: steps.every(row => JSON.parse(row.description)?.ok === true),
    }
  } catch {
    throw new Error("d42_observations_invalid")
  }
}

function checkD42(directory, kitFile, expectedTestRevision, installer, build) {
  requireEvidence(directory && kitFile, "d42_inputs_incomplete")
  requireEvidence(/^[0-9a-f]{40}$/u.test(expectedTestRevision), "d42_test_revision_invalid")
  const packagedExecutableSha256 = readVerifiedPayloadHash(kitFile, installer, build, "d42_kit")
  const run = readEvidence(path.join(directory, "identitate.json"), "d42_run_identity")
  requireEvidence(run?.id === path.basename(directory) && run.file === d42File
    && typeof run.filter === "string" && run.filter.trim() === "D42 C" && run.mode === "candidate-copy"
    && run.profile === "clean" && run.buildCommit === build.commit && matchesVersion(run.version, build.version)
    && matchesHash(run.sha256, { sha256: packagedExecutableSha256 }), "d42_run_identity_mismatch")
  requireEvidence(run.testRevision === expectedTestRevision, "d42_test_revision_mismatch")
  requireEvidence(run.exitCode === 0, "d42_run_failed")

  const report = readEvidence(path.join(directory, "playwright.json"), "d42_run_report")
  requireEvidence(Array.isArray(report?.suites) && report.suites.length === 1 && report.suites[0]?.file === d42File,
    "d42_case_mismatch")
  const cases = journeys(report)
  requireEvidence(cases.length === 1 && cases[0].title === d42Title, "d42_case_mismatch")
  const testCase = cases[0].t
  const attempt = testCase.results?.[0]
  requireEvidence(testCase.results?.length === 1 && attempt?.retry === 0 && attempt.status === "passed"
    && testCase.expectedStatus === "passed" && testCase.status === "expected" && judecaRularea(directory).ok, "d42_run_failed")
  const reportStart = Date.parse(report.stats?.startTime)
  const attemptStart = Date.parse(attempt.startTime)
  requireEvidence(Date.parse(run.startedUtc) <= reportStart && reportStart <= attemptStart
    && attemptStart <= Date.parse(run.finishedUtc), "d42_attempt_mismatch")

  const { before, after, stepsPassed } = d42Observations(attempt.annotations)
  const beforeRuns = before?.ture
  const afterRuns = after?.final?.ture
  requireEvidence(stepsPassed && before?.fel === "nu-ajunge" && after?.fel === before.fel
    && before.drum?.cazute === 1 && before.drum.intrerupte === 1
    && Array.isArray(beforeRuns) && beforeRuns.length === 0
    && ["Trimite din nou", "rescris și trimis"].includes(after.gest)
    && Array.isArray(afterRuns) && afterRuns.length === 1 && typeof afterRuns[0] === "string" && afterRuns[0].trim()
    && after.final.bule === 1, "d42_observations_mismatch")
  return { status: "passed", case: "C (Codex)", installerSha256: installer.sha256, packagedExecutableSha256,
    testRevision: expectedTestRevision, runsBeforeRetry: beforeRuns.length, runsAfterRetry: afterRuns.length, requestBudget: pending }
}

function readCapturePng(file, label) {
  const bytes = readEvidence(file, label + "_capture", value => value)
  const invalid = label + "_capture_invalid_png"
  requireEvidence(bytes.length > 33 && bytes.subarray(0, 16).toString("hex") === "89504e470d0a1a0a0000000d49484452"
    && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0, invalid)
  let offset = 8
  let hasImageData = false
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset)
    const end = offset + 8 + size
    const name = bytes.toString("ascii", offset + 4, offset + 8)
    requireEvidence(end + 4 <= bytes.length && crc32(bytes.subarray(offset + 4, end)) === bytes.readUInt32BE(end),
      invalid)
    offset = end + 4
    if (name === "IDAT" && size > 0) hasImageData = true
    if (name === "IEND") {
      requireEvidence(hasImageData && size === 0 && offset === bytes.length, invalid)
      return bytes
    }
  }
  throw new Error(invalid)
}

function readCaptureAttempt(reportFile, title, label, selectWitness, stepNames) {
  const report = readEvidence(reportFile, label + "_report")
  requireEvidence(Array.isArray(report?.suites) && report.suites.length === 1
    && report.suites[0]?.file === "sabotaj-9-capturi-versiune.spec.ts", label + "_case_mismatch")
  const cases = journeys(report)
  requireEvidence(cases.length === 1 && cases[0].title === title, label + "_case_mismatch")
  const testCase = cases[0].t
  const attempt = testCase.results?.[0]
  requireEvidence(testCase.results?.length === 1 && attempt?.retry === 0 && attempt.status === "passed"
    && testCase.expectedStatus === "passed" && testCase.status === "expected"
    && Array.isArray(attempt.annotations), label + "_run_failed")
  const captures = attempt.annotations.filter(row => row?.type === "capturi-" + label.toUpperCase())
  requireEvidence(captures.length === 1, label + "_witness_missing")
  try {
    const result = verdict(cases[0])
    requireEvidence(result.ok && result.steps.length === 2
      && result.steps.every((step, index) => step.ok === true && (!stepNames || step.nume === stepNames[index])), label + "_run_failed")
    return { report, attempt, witness: selectWitness(JSON.parse(captures[0].description)) }
  } catch {
    throw new Error(label + "_witness_invalid")
  }
}

function requireCaptureCheckout(checkout, testRevision, label) {
  requireEvidence(checkout?.before?.commit === testRevision && checkout?.after?.commit === testRevision
    && checkout.before.clean === true && checkout.after.clean === true, label + "_checkout_mismatch")
}

function requireCaptureLaunch(launch, end, packagedExecutableSha256, version, label) {
  const { pulse } = launch
  requireEvidence(launch.exeSha256 === packagedExecutableSha256, label + "_executable_mismatch")
  requireEvidence(/^stacheta-[0-9a-f]{20}$/u.test(launch.runId) && Number.isSafeInteger(launch.pid) && launch.pid > 0
    && pulse?.testMode === true && pulse.pid === launch.pid && pulse.runId === launch.runId
    && matchesVersion(pulse.version, version), label + "_ready_mismatch")
  const readyAt = pulse.homeReadyAtEpochMs
  requireEvidence(readyAt === null || (Number.isSafeInteger(readyAt) && launch.startedAt <= readyAt && readyAt <= end),
    label + "_ready_mismatch")
}

function captureFolder(reportFile, captureDirectory, label) {
  requireEvidence(typeof captureDirectory === "string" && /^dovezi\/[\p{L}\p{N}_-]+$/u.test(captureDirectory),
    label + "_capture_path_mismatch")
  return path.join(path.dirname(reportFile), captureDirectory, "capturi-maintainer")
}

function checkK1(reportFile, kitFile, testRevision, installer, build) {
  requireEvidence(reportFile && kitFile, "k1_inputs_incomplete")
  requireEvidence(isTrustedCaptureRevision(testRevision, firstK1Capture), "k1_test_revision_untrusted")
  const packagedExecutableSha256 = readVerifiedPayloadHash(kitFile, installer, build, "k1_kit")
  const { report, attempt, witness } = readCaptureAttempt(reportFile, k1Title, "k1", value => value, k1Steps)
  const { launch, checkout, captureDirectory, turn } = witness ?? {}
  requireCaptureCheckout(checkout, testRevision, "k1")
  const started = Date.parse(attempt.startTime)
  requireEvidence(Number.isFinite(attempt.duration) && attempt.duration > 0
    && Date.parse(report.stats?.startTime) <= started && Number.isSafeInteger(checkout.before.checkedAt)
    && Number.isSafeInteger(checkout.after.checkedAt) && Number.isSafeInteger(launch?.startedAt)
    && started <= checkout.before.checkedAt && checkout.before.checkedAt <= launch.startedAt
    && launch.startedAt <= checkout.after.checkedAt && checkout.after.checkedAt <= started + attempt.duration,
    "k1_attempt_mismatch")
  requireCaptureLaunch(launch, checkout.after.checkedAt, packagedExecutableSha256, build.version, "k1")
  requireEvidence(turn?.harness === "codex" && turn.status === "finished" && turn.submissionCount === 1
    && typeof turn.runId === "string" && turn.runId.trim() && turn.responseId === k1ResponseId(turn.runId)
    && isDeepStrictEqual(turn.historyBefore, []) && isDeepStrictEqual(turn.historyAfter, [turn.runId]), "k1_turn_mismatch")
  requireEvidence(Array.isArray(turn.rows) && turn.rows.length === k1Files.length
    && turn.rows.every(row => row?.open === false && row.responseId === turn.responseId && typeof row.file === "string")
    && isDeepStrictEqual(turn.rows.map(row => row.file).sort(), k1Files.toSorted()), "k1_rows_mismatch")
  const folder = captureFolder(reportFile, captureDirectory, "k1")
  const capture = capturePngReceipt(k1CaptureName, readCapturePng(path.join(folder, k1CaptureName + ".png"), "k1"))
  requireEvidence(isDeepStrictEqual(witness.capture, capture), "k1_capture_hash_mismatch")
  return { status: "passed", installerSha256: installer.sha256, packagedExecutableSha256, testRevision,
    harness: turn.harness, submissionCount: turn.submissionCount, closedFiles: k1Files, captureSha256: capture.sha256 }
}

function checkK2(reportFile, kitFile, testRevision, installer, build) {
  requireEvidence(reportFile && kitFile, "k2_inputs_incomplete")
  requireEvidence(isTrustedCaptureRevision(testRevision, firstIndependentK2), "k2_test_revision_untrusted")
  const packagedExecutableSha256 = readVerifiedPayloadHash(kitFile, installer, build, "k2_kit")
  const { report, attempt, witness } = readCaptureAttempt(reportFile, k2Title, "k2", value => value)
  const { launch, checkout, captureDirectory, git, browser } = witness ?? {}
  requireCaptureCheckout(checkout, testRevision, "k2")
  const started = Date.parse(attempt.startTime)
  requireEvidence(Number.isFinite(attempt.duration) && attempt.duration > 0
    && Date.parse(report.stats?.startTime) <= started && Number.isSafeInteger(checkout.before.checkedAt)
    && Number.isSafeInteger(checkout.after.checkedAt) && Number.isSafeInteger(launch?.startedAt)
    && started <= checkout.before.checkedAt && checkout.before.checkedAt <= launch.startedAt
    && launch.startedAt <= checkout.after.checkedAt && checkout.after.checkedAt <= started + attempt.duration,
    "k2_attempt_mismatch")
  requireCaptureLaunch(launch, checkout.after.checkedAt, packagedExecutableSha256, build.version, "k2")
  requireEvidence(git?.branch === k2Branch && Array.isArray(git.alerts) && git.alerts.length === 0
    && browser?.toolbarVisible === true && Array.isArray(browser.alerts) && browser.alerts.length === 0,
    "k2_observation_mismatch")
  const folder = captureFolder(reportFile, captureDirectory, "k2")
  const captures = Object.fromEntries(Object.entries(k2CaptureNames).map(([key, name]) =>
    [key, capturePngReceipt(name, readCapturePng(path.join(folder, name + ".png"), "k2"))]))
  requireEvidence(isDeepStrictEqual(witness.captures, captures), "k2_capture_hash_mismatch")
  return { status: "passed", installerSha256: installer.sha256, packagedExecutableSha256, testRevision,
    gitBranch: git.branch, captureSha256: { git: captures.git.sha256, browser: captures.browser.sha256 } }
}

function checkK3(reportFile, kitFile, testRevision, installer, build) {
  requireEvidence(reportFile && kitFile, "k3_inputs_incomplete")
  requireEvidence(isTrustedCaptureRevision(testRevision, firstK3Scheduler), "k3_test_revision_untrusted")
  const packagedExecutableSha256 = readVerifiedPayloadHash(kitFile, installer, build, "k3_kit")
  const { report, attempt, witness } = readCaptureAttempt(reportFile, k3Title, "k3", value => value, k3Steps)
  const { checkout, beforeLaunch, afterLaunch, quitRequestedAt, quitCompletedAt, observedAt, scheduler } = witness ?? {}
  requireCaptureCheckout(checkout, testRevision, "k3")
  const started = Date.parse(attempt.startTime)
  const timeline = [started, checkout.before.checkedAt, beforeLaunch?.startedAt, quitRequestedAt, quitCompletedAt,
    afterLaunch?.startedAt, observedAt, checkout.after.checkedAt]
  requireEvidence(timeline.every((instant, index) => Number.isSafeInteger(instant) && (index === 0 || timeline[index - 1] <= instant))
    && beforeLaunch.startedAt < afterLaunch.startedAt && Number.isFinite(attempt.duration) && attempt.duration > 0
    && Date.parse(report.stats?.startTime) <= started && checkout.after.checkedAt <= started + attempt.duration,
    "k3_attempt_mismatch")
  requireEvidence(beforeLaunch.runId === witness.launchBefore && afterLaunch.runId === witness.launchAfter
    && beforeLaunch.runId !== afterLaunch.runId, "k3_ready_mismatch")
  requireCaptureLaunch(beforeLaunch, quitRequestedAt, packagedExecutableSha256, build.version, "k3")
  requireCaptureLaunch(afterLaunch, checkout.after.checkedAt, packagedExecutableSha256, build.version, "k3")

  const { runId, workspaceId, conversationId, historyBefore, historyAfter, handoffRunId, draft } = witness
  requireEvidence([runId, workspaceId, conversationId].every(value => typeof value === "string" && value.trim())
    && witness.before === "running" && witness.after === "interrupted" && handoffRunId === null && witness.stop === false
    && isDeepStrictEqual(historyBefore, [runId]) && isDeepStrictEqual(historyAfter, [runId]), "k3_run_observation_mismatch")
  requireEvidence(typeof draft?.beforeSha256 === "string" && /^[0-9a-f]{64}$/u.test(draft.beforeSha256)
    && draft.beforeSha256 !== createHash("sha256").digest("hex") && draft.beforeSha256 === draft.afterSha256,
    "k3_draft_mismatch")
  requireEvidence(scheduler?.tenant === k3SchedulerTenant && scheduler.startedAt === afterLaunch.startedAt
    && Array.isArray(scheduler.lines) && scheduler.lines.length === 4
    && scheduler.lines.every(line => typeof line === "string" && line.length <= 4096), "k3_scheduler_mismatch")
  const replayed = postQuitResumeWitness(scheduler.lines.join("\n"), afterLaunch.startedAt)
  requireEvidence(replayed.sweeps.length === 2 && replayed.sweeps.every(sweep => Date.parse(sweep.utc) <= observedAt)
    && isDeepStrictEqual(replayed.lines, scheduler.lines) && isDeepStrictEqual(replayed.sweeps, scheduler.sweeps),
    "k3_scheduler_mismatch")

  const folder = captureFolder(reportFile, witness.captureDirectory, "k3")
  const capture = capturePngReceipt(k3CaptureName, readCapturePng(path.join(folder, k3CaptureName + ".png"), "k3"))
  requireEvidence(isDeepStrictEqual(witness.capture, capture), "k3_capture_hash_mismatch")
  return { status: "passed", installerSha256: installer.sha256, packagedExecutableSha256, testRevision,
    draftPreserved: true, successorCount: 0, observedPastSchedulerPass: true, captureSha256: capture.sha256 }
}

function checkK4(reportFile, kitFile, testRevision, installer, build) {
  requireEvidence(reportFile && kitFile, "k4_inputs_incomplete")
  requireEvidence(isTrustedK4Revision(testRevision), "k4_test_revision_untrusted")
  const packagedExecutableSha256 = readVerifiedPayloadHash(kitFile, installer, build, "k4_kit")
  const { report, attempt, witness: offline } = readCaptureAttempt(reportFile, k4Title, "k4", value => value?.offline)
  requireEvidence(offline?.networkBoundary === "application-proxy-cut", "k4_proxy_scope_mismatch")
  const { before, after, checkout, captureDirectory } = offline
  requireCaptureCheckout(checkout, testRevision, "k4")
  const started = Date.parse(attempt.startTime)
  requireEvidence(Number.isFinite(attempt.duration) && attempt.duration > 0
    && Date.parse(report.stats?.startTime) <= started && Number.isSafeInteger(checkout.before.checkedAt)
    && Number.isSafeInteger(checkout.after.checkedAt) && Number.isSafeInteger(before?.startedAt)
    && Number.isSafeInteger(after?.startedAt) && started <= checkout.before.checkedAt
    && checkout.before.checkedAt <= before.startedAt && before.startedAt < after.startedAt
    && after.startedAt <= checkout.after.checkedAt && checkout.after.checkedAt <= started + attempt.duration, "k4_attempt_mismatch")
  requireEvidence(before.runId !== after.runId, "k4_ready_mismatch")
  requireCaptureLaunch(before, after.startedAt, packagedExecutableSha256, build.version, "k4")
  requireCaptureLaunch(after, checkout.after.checkedAt, packagedExecutableSha256, build.version, "k4")
  const folder = captureFolder(reportFile, captureDirectory, "k4")
  const startup = readCapturePng(path.join(folder, k4CaptureName.startup + ".png"), "k4")
  const conversation = readCapturePng(path.join(folder, k4CaptureName.conversation + ".png"), "k4")
  let measured
  try {
    measured = k4OfflineWitness(before, after, startup, conversation)
  } catch {
    throw new Error("k4_selection_mismatch")
  }
  requireEvidence(isDeepStrictEqual(offline.captures, measured.captures), "k4_capture_hash_mismatch")
  return { status: "passed", networkBoundary: measured.networkBoundary, installerSha256: installer.sha256,
    packagedExecutableSha256, testRevision,
    nativeHomeReadyAtEpochMs: { before: before.pulse.homeReadyAtEpochMs, after: after.pulse.homeReadyAtEpochMs },
    captureSha256: {
      startup: measured.captures.startup.sha256, conversation: measured.captures.conversation.sha256,
    } }
}

function checkOptionalEvidence(file, check) {
  if (!file) return pending
  try {
    return check(file)
  } catch (error) {
    return { status: "failed", reason: error.message }
  }
}

function writeReceipt(file, receipt) {
  const temporary = file + "." + randomUUID() + ".tmp"
  writeFileSync(temporary, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", flush: true })
  try {
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function localPath(value) {
  const file = path.resolve(value)
  requireEvidence(!file.startsWith("\\\\"), "local_path_required")
  return file
}

async function main() {
  const { values } = parseArgs({
    options: {
      installer: { type: "string" },
      "build-receipt": { type: "string" },
      commit: { type: "string" },
      "bench-summary": { type: "string" },
      "upgrade-previous-installer": { type: "string" },
      "upgrade-previous-kit": { type: "string" },
      "upgrade-target-kit": { type: "string" },
      "treapta2-receipt": { type: "string" },
      "lant-rapid-campaign": { type: "string" },
      "lant-rapid-kit": { type: "string" },
      "lant-rapid-list": { type: "string" },
      "d42-run": { type: "string" },
      "d42-kit": { type: "string" },
      "d42-test-revision": { type: "string" },
      "k1-report": { type: "string" },
      "k1-kit": { type: "string" },
      "k1-test-revision": { type: "string" },
      "k2-report": { type: "string" },
      "k2-kit": { type: "string" },
      "k2-test-revision": { type: "string" },
      "k3-report": { type: "string" },
      "k3-kit": { type: "string" },
      "k3-test-revision": { type: "string" },
      "k4-report": { type: "string" },
      "k4-kit": { type: "string" },
      "k4-test-revision": { type: "string" },
    },
  })
  requireEvidence(values.installer && values["build-receipt"] && values.commit,
    "usage: node scripts/release/write-local-release-receipt.mjs --installer EXE --build-receipt JSON --commit SHA [--bench-summary JSON [--upgrade-previous-installer EXE --upgrade-previous-kit JSON --upgrade-target-kit JSON]] [--treapta2-receipt JSON] [--lant-rapid-campaign DIR --lant-rapid-kit JSON --lant-rapid-list TXT] [--d42-run DIR --d42-kit JSON [--d42-test-revision SHA]] [--k1-report JSON --k1-kit JSON [--k1-test-revision SHA]] [--k2-report JSON --k2-kit JSON [--k2-test-revision SHA]] [--k3-report JSON --k3-kit JSON [--k3-test-revision SHA]] [--k4-report JSON --k4-kit JSON [--k4-test-revision SHA]]")
  const installerPath = localPath(values.installer)
  const buildPath = localPath(values["build-receipt"])
  const summaryPath = values["bench-summary"] === undefined ? null : localPath(values["bench-summary"])
  const upgradePaths = ["upgrade-previous-installer", "upgrade-previous-kit", "upgrade-target-kit"]
    .map(key => values[key] === undefined ? null : localPath(values[key]))
  const treapta2Path = values["treapta2-receipt"] === undefined ? null : localPath(values["treapta2-receipt"])
  const [campaignPath, kitPath, listPath] = ["lant-rapid-campaign", "lant-rapid-kit", "lant-rapid-list"]
    .map(key => values[key] === undefined ? null : localPath(values[key]))
  const [d42RunPath, d42KitPath] = ["d42-run", "d42-kit"].map(key => values[key] === undefined ? null : localPath(values[key]))
  const d42TestRevision = values["d42-test-revision"]
  const [k1ReportPath, k1KitPath] = ["k1-report", "k1-kit"].map(key => values[key] === undefined ? null : localPath(values[key]))
  const k1TestRevision = values["k1-test-revision"]
  const [k2ReportPath, k2KitPath] = ["k2-report", "k2-kit"].map(key => values[key] === undefined ? null : localPath(values[key]))
  const k2TestRevision = values["k2-test-revision"]
  const [k3ReportPath, k3KitPath] = ["k3-report", "k3-kit"].map(key => values[key] === undefined ? null : localPath(values[key]))
  const k3TestRevision = values["k3-test-revision"]
  const [k4ReportPath, k4KitPath] = ["k4-report", "k4-kit"].map(key => values[key] === undefined ? null : localPath(values[key]))
  const k4TestRevision = values["k4-test-revision"]
  const output = path.join(path.dirname(installerPath), "release-receipt.json")
  requireEvidence(path.extname(installerPath).toLowerCase() === ".exe", "installer_exe_required")
  requireEvidence([buildPath, summaryPath, treapta2Path, kitPath, listPath, d42KitPath, k1ReportPath, k1KitPath, k2ReportPath, k2KitPath,
    k3ReportPath, k3KitPath, k4ReportPath, k4KitPath, ...upgradePaths]
    .every(file => !file || path.relative(output, file) !== ""),
    "receipt_output_overlaps_input")
  const build = readEvidence(buildPath, "build_receipt")
  const recordedPath = build?.installer?.path
  requireEvidence(typeof recordedPath === "string" && path.isAbsolute(recordedPath)
    && path.relative(installerPath, recordedPath) === "", "build_installer_path_mismatch")
  const installer = { fileName: path.basename(installerPath), ...await installerHashes(installerPath) }
  assertCodevalancheDesktopTauriBuildReceiptInstaller({ receipt: build, commit: values.commit, installer })

  const { reopenPerformance = pending, ...firstLocalProject } = checkOptionalEvidence(summaryPath,
    file => checkBench(file, installer, build))
  const upgradeNMinus1ToN = await checkBenchUpgrade(summaryPath, installer, build, upgradePaths)
  const treapta2 = checkOptionalEvidence(treapta2Path, file => checkTreapta2(file, installer, build))
  const lantRapid = checkOptionalEvidence(campaignPath || kitPath || listPath,
    () => checkLantRapid(campaignPath, kitPath, listPath, installer, build))
  const d42 = checkOptionalEvidence(d42RunPath || d42KitPath || d42TestRevision !== undefined,
    () => checkD42(d42RunPath, d42KitPath, d42TestRevision ?? build.commit, installer, build))
  const k1 = checkOptionalEvidence(k1ReportPath || k1KitPath || k1TestRevision !== undefined,
    () => checkK1(k1ReportPath, k1KitPath, k1TestRevision ?? build.commit, installer, build))
  const k2 = checkOptionalEvidence(k2ReportPath || k2KitPath || k2TestRevision !== undefined,
    () => checkK2(k2ReportPath, k2KitPath, k2TestRevision ?? build.commit, installer, build))
  const k3 = checkOptionalEvidence(k3ReportPath || k3KitPath || k3TestRevision !== undefined,
    () => checkK3(k3ReportPath, k3KitPath, k3TestRevision ?? build.commit, installer, build))
  const k4 = checkOptionalEvidence(k4ReportPath || k4KitPath || k4TestRevision !== undefined,
    () => checkK4(k4ReportPath, k4KitPath, k4TestRevision ?? build.commit, installer, build))
  const failedProbe = [firstLocalProject, treapta2, lantRapid, d42, k1, k2, k3, k4].find(result => result.status === "failed")
  const failed = failedProbe ?? [reopenPerformance, upgradeNMinus1ToN].find(result => result.status === "failed")
  writeReceipt(output, {
    schema: "codevalanche.s9-local-release-receipt@1",
    scope: "local-qa",
    commit: build.commit,
    version: build.version,
    installer,
    checks: {
      buildIdentity: { status: "passed" },
      installerSizeBytes: { status: "passed", value: installer.sizeBytes },
      exeProbes: {
        status: failedProbe ? "failed" : "pending",
        firstLocalProject,
        required: {
          "Lant-Rapid": lantRapid,
          D42: d42,
          "Treapta 2": treapta2,
          K1: k1,
          K2: k2,
          K3: k3,
          K4: k4,
        },
      },
      upgradeNMinus1ToN,
      rollbackNToNMinus1: pending,
      reopenPerformance,
      coldStartMs: pending,
      idleRamBytes: pending,
      cargoAudit: pending,
      npmAudit: pending,
      freeDiskBytes: pending,
      guardRegressions: pending,
    },
  })
  console.log(output)
  if (failed) throw new Error(failed.reason)
}

try {
  await main()
} catch (error) {
  console.error("[local-release-receipt] " + error.message)
  process.exitCode = 1
}
