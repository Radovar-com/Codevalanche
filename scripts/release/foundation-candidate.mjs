import { execFileSync, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statfsSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { buildCodevalancheDesktopBuildEnvironments, readWindowsEnvValue } from "../codevalanche-desktop-build-env.mjs"
import { CODEVALANCHE_DESKTOP_VERSION_MIRRORS, displayCodevalancheDesktopVersion, nextCodevalancheDesktopVersion, readCodevalancheDesktopVersion, writeCodevalancheDesktopVersion } from "../codevalanche-desktop-version.mjs"
import { createCandidateBinding, reclaimAbandonedLease } from "../codevalanche-playlist-build-gate.mjs"
import { assertCodevalancheDesktopGitSourceRoot } from "../codevalanche-desktop-git-binding.mjs"
import { CODEVALANCHE_DESKTOP_DEFAULT_BUILD_CHANNEL } from "../codevalanche-desktop-tauri-release-binding.mjs"
import { DEFENDER_SCAN_RECEIPT_FILE_NAME, defenderScanReceiptProblems, scanInstallerWithDefender } from "./defender-installer-scan.mjs"
import { installerHashes, plainFile } from "./installer-file-identity.mjs"

const schema = "codevalanche.foundation-candidate@1"
const scenarioName = "first-local-project"
const benchScript = "scripts/installer-bench/run.ps1"
const buildSlotScript = fileURLToPath(new URL("./foundation-candidate-build-slot.ps1", import.meta.url))
const singleInstanceFile = "single-instance.json"
const reopenedDraftFile = "draft-after.json"
const versionPaths = CODEVALANCHE_DESKTOP_VERSION_MIRRORS.map(({ file }) => file)
/** Tipar 15: a build needs about 18 GB; below this the candidate stops before burning one. */
export const CANDIDATE_MIN_FREE_BYTES = 25 * 1024 ** 3
const hash = bytes => createHash("sha256").update(bytes).digest("hex")
const normalize = text => text.replace(/\r\n/gu, "\n")
const samePath = (a, b) => path.relative(a, b) === ""
const assert = (ok, message) => { if (!ok) throw new Error(message) }

function parseJson(bytes) {
  return JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/u, ""))
}

function readJson(file) {
  return parseJson(readFileSync(file))
}

function checkpoint(file) {
  try {
    const stat = lstatSync(file)
    assert(stat.isFile() && samePath(file, realpathSync(file)), "candidate_invalid_checkpoint: " + file)
    return readJson(file)
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null
    throw error
  }
}

function writeJson(file, data) {
  const temporary = file + "." + randomUUID() + ".tmp"
  writeFileSync(temporary, JSON.stringify(data, null, 2) + "\n", { flag: "wx", flush: true })
  renameSync(temporary, file)
}

function lease(directory) {
  const marker = path.join(directory, "build.lease")
  const record = path.join(marker, "owner.json")
  const owner = { schema: "CODEVALANCHE_PLAYLIST_BUILD_LEASE_V1", pid: process.pid, startedAt: new Date().toISOString(), token: randomUUID() }
  const take = () => {
    try { mkdirSync(marker); return true } catch (error) {
      if (error.code !== "EEXIST") throw error
      return false
    }
  }
  assert(take() || (reclaimAbandonedLease(marker) && take()), "candidate_worktree_busy")
  writeFileSync(record, JSON.stringify(owner), { flag: "wx", flush: true })
  return () => {
    assert(readJson(record).token === owner.token, "candidate_lease_owner_changed")
    unlinkSync(record)
    rmdirSync(marker)
  }
}

function makeGit(root) {
  return (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
}

function sourceVersion(root, git, branch, baseCommit, requestedVersion, directory) {
  assert(git("symbolic-ref", "--short", "HEAD").trim() === branch, "candidate_wrong_branch")
  const readBase = file => git("show", baseCommit + ":" + path.relative(root, file).split(path.sep).join("/"))
  const previous = readCodevalancheDesktopVersion(root, readBase)
  const version = nextCodevalancheDesktopVersion(previous, { kind: "set", version: requestedVersion })
  const expected = new Map()
  writeCodevalancheDesktopVersion(root, version, { readText: readBase, writeText: (file, text) => expected.set(file, normalize(text)) })
  const intentFile = path.join(directory, "version-intent.json")
  const intent = checkpoint(intentFile)
  const status = () => git("status", "--porcelain=v1", "-z", "--untracked-files=all")
  if (git("rev-parse", "HEAD").trim() === baseCommit) {
    const changes = status()
    if (changes) {
      assert(intent?.baseCommit === baseCommit && intent?.version === version, "candidate_dirty_checkout_without_matching_intent")
      for (const entry of changes.split("\0").filter(Boolean)) {
        const file = entry.slice(3)
        assert(/^( M|M |MM) /u.test(entry) && versionPaths.includes(file), "candidate_unrelated_checkout_change")
        const absolute = path.join(root, file)
        for (const text of [git("show", ":" + file), readFileSync(absolute, "utf8")]) {
          assert([normalize(readBase(absolute)), expected.get(absolute)].includes(normalize(text)), "candidate_unrelated_version_file_change")
        }
      }
    }
    writeJson(intentFile, { baseCommit, version })
    writeCodevalancheDesktopVersion(root, version, { readText: readBase, writeText: writeFileSync })
    git("add", "--", ...versionPaths)
    git("commit", "-m", "chore(desktop): candidate " + displayCodevalancheDesktopVersion(version))
  }
  const commit = git("rev-parse", "HEAD").trim()
  assert(!status(), "candidate_checkout_not_clean")
  assert(git("rev-list", "--parents", "-n", "1", commit).trim() === commit + " " + baseCommit, "candidate_head_is_not_version_commit")
  const changed = git("diff", "--name-only", "-z", baseCommit, commit).split("\0").filter(Boolean)
  assert(!git("diff", "--summary", baseCommit, commit), "candidate_version_commit_has_unexpected_modes")
  assert(changed.length === versionPaths.length && changed.every(file => versionPaths.includes(file)), "candidate_version_commit_has_unexpected_files")
  for (const [file, text] of expected) {
    assert(normalize(readFileSync(file, "utf8")) === text, "candidate_version_commit_has_unexpected_content")
  }
  return { commit, version }
}

const buildFile = "codevalanche-desktop-tauri-build-receipt.json"
const artifactFile = "codevalanche-desktop-tauri-artifact-receipt.json"
const inventoryFile = "codevalanche-desktop-package-inventory.json"
const observationsFile = "codevalanche-desktop-build-observations.json"

async function checkBuild({ buildOutput, commit, version }) {
  const built = [buildFile, artifactFile, inventoryFile, observationsFile].map(name => {
    const file = path.join(buildOutput, name)
    plainFile(file)
    return readFileSync(file, "utf8")
  })
  const [receipt, artifact, inventory, observed] = built.map(raw => JSON.parse(raw))
  const fileName = inventory.installer?.fileName
  assert(typeof fileName === "string" && /^Codevalanche-Desktop-Setup-[\w.+-]+\.exe$/u.test(fileName), "candidate_invalid_installer_name")
  const installer = path.join(buildOutput, fileName)
  const identity = await installerHashes(installer)
  const { sha256, sha512, sizeBytes } = identity
  const { channel } = receipt
  assert(receipt.commit === commit && receipt.version === version && channel === CODEVALANCHE_DESKTOP_DEFAULT_BUILD_CHANNEL
    && receipt.payloadProfile === "native" && receipt.installer?.sha512 === sha512
    && inventory.installer.sha512 === Buffer.from(sha512, "base64").toString("hex"),
  "candidate_build_identity_mismatch")
  assert(artifact.schema === "codevalanche.desktop.tauri-artifact-receipt@1" && artifact.ok === true
    && artifact.releaseBindable === true && artifact.payloadProfile === "native"
    && artifact.buildInfo?.commit === commit && artifact.buildInfo.version === version && artifact.buildInfo.channel === channel
    && artifact.size?.installer?.sha256 === sha256 && artifact.size.installer.sha512 === sha512
    && artifact.size.installer.sizeBytes === sizeBytes, "candidate_payload_verification_missing_or_mismatched")
  const candidate = createCandidateBinding({ inventory, buildReceipt: receipt, inventorySha256: hash(built[2]), installerSha256: sha256, installerSize: sizeBytes })
  assert(inventory.npmPackages?.length && inventory.cargoPackages?.length && inventory.lockfiles?.length,
    "candidate_dependency_inventory_missing")
  const audit = observed.stages?.find(stage => stage.name === "node:audit-codevalanche-desktop-runtime-dependencies.mjs")
  assert(observed.schema === "codevalanche.stage-observations@1" && observed.complete === true && observed.outcome === "passed"
    && typeof observed.runId === "string" && observed.runId === receipt.stageObservations?.runId
    && observed.identity?.sourceCommit === commit && observed.identity.productVersion === version
    && observed.identity.payloadProfile === "native" && observed.identity.channel === channel
    && audit?.status === "passed" && audit.exitCode === 0
    && observed.stages.some(stage => stage.name === "verify:vc-runtime" && stage.status === "passed"),
  "candidate_native_verification_missing_or_mismatched")
  return { installer, ...identity, channel, exeSha256: candidate.binding.exeSha256, receiptsSha256: built.map(hash) }
}

function cleanScan(receipt, input) {
  return defenderScanReceiptProblems(receipt, { installerSha256: input.sha256 }).length === 0
    && receipt.installer.fileName === path.basename(input.installer) && receipt.installer.sizeBytes === input.sizeBytes
    && receipt.tool?.antivirusEnabled !== false
}

function singleInstanceProblem(attempt, witness, reopenedDraftBytes) {
  if (attempt.singleInstanceError) return attempt.singleInstanceError
  if (witness === undefined) return "f2_single_instance_witness_missing"
  if (witness?.passed !== true) return "f2_single_instance_guest_probe_did_not_pass"

  const proof = attempt.singleInstance
  const pid = proof?.beforePids?.[0]
  const positivePid = value => Number.isSafeInteger(value) && value > 0
  if (!(Array.isArray(proof?.beforePids) && proof.beforePids.length === 1 && positivePid(pid)
    && positivePid(proof.secondPid) && proof.secondPid !== pid && proof.secondExitCode === 0
    && Array.isArray(proof.afterPids) && proof.afterPids.length === 1 && proof.afterPids[0] === pid
    && isDeepStrictEqual(witness.singleInstance, proof))) {
    return "f2_single_instance_witness_process_mismatch"
  }
  // The guest writes the attempt's unique draft into the UI observation.
  if (typeof attempt.attemptId !== "string" || !/^[A-F0-9]{12}$/u.test(attempt.attemptId)
    || attempt.draftMarker !== "BENCH-DRAFT-" + attempt.attemptId
    || witness.ui?.composerValue !== attempt.draftMarker || witness.ui.projectSelected !== true
    || witness.ui.processId !== pid) {
    return "f2_single_instance_witness_attempt_mismatch"
  }
  if (reopenedDraftBytes === undefined) return "f2_single_instance_reopened_draft_missing"
  let reopenedDraft
  try {
    reopenedDraft = parseJson(reopenedDraftBytes)
  } catch {
    return "f2_single_instance_reopened_draft_unreadable"
  }
  if (reopenedDraft?.processId !== pid) return "f2_single_instance_reopened_draft_process_mismatch"
  if (reopenedDraft.composerValue !== attempt.draftMarker) return "f2_single_instance_reopened_draft_attempt_mismatch"
}

function readBench(output, input) {
  const summary = path.join(output, "summary.json")
  plainFile(summary)
  const summaryBytes = readFileSync(summary)
  const evidenceSha256 = [hash(summaryBytes)]
  const singleInstanceIssues = []
  const installedScans = []
  const report = parseJson(summaryBytes)
  const scenario = report.scenarios?.find(row => row.scenario === scenarioName)
  const versionForms = [input.version, displayCodevalancheDesktopVersion(input.version)]
  assert(report.installer?.sha256?.toLowerCase() === input.sha256 && report.installer.name === path.basename(input.installer)
    && versionForms.includes(report.installer.fileVersion) && scenario?.status === "passed"
    && scenario.score === "5/5" && scenario.passed === 5 && scenario.failed === 0 && scenario.blocked === 0
    && scenario.attempts?.length === 5,
  "candidate_bench_result_missing_or_mismatched: " + summary)
  for (const [index, attempt] of scenario.attempts.entries()) {
    const expectedOutput = scenarioName + "/attempt-0" + (index + 1) + "/guest"
    assert(attempt.status === "passed" && attempt.survived === true && attempt.attempt === index + 1
      && attempt.version === report.installer.fileVersion
      && attempt.output === expectedOutput && Array.isArray(attempt.evidence) && attempt.evidence.some(name => name !== singleInstanceFile),
    "candidate_invalid_bench_attempt: " + (index + 1))
    let witness
    let witnessReadProblem
    let reopenedDraftBytes
    for (const name of attempt.evidence) {
      assert(typeof name === "string" && name.split(/[\\/]/u).every(part => part && part !== "." && part !== ".." && !/[:*?]/u.test(part)),
        "candidate_invalid_bench_evidence_path")
      const file = path.join(output, expectedOutput, name)
      try {
        plainFile(file)
        const bytes = readFileSync(file)
        if (name === singleInstanceFile) witness = parseJson(bytes)
        else if (name === reopenedDraftFile) reopenedDraftBytes = bytes
        evidenceSha256.push(hash(bytes))
      } catch (error) {
        if (name !== singleInstanceFile) throw error
        witnessReadProblem = "f2_single_instance_witness_unreadable"
      }
    }
    const reason = witnessReadProblem ?? singleInstanceProblem(attempt, witness, reopenedDraftBytes)
    if (reason) singleInstanceIssues.push({ attempt: attempt.attempt, reason })
    installedScans.push(typeof attempt.defenderInstalled === "string" ? attempt.defenderInstalled : "not_run")
  }
  return { summary, evidenceSha256, score: scenario.score,
    singleInstance: singleInstanceIssues.length === 0, singleInstanceIssues, defenderInstalled: installedScans }
}

function run(command, args, root, env) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit", windowsHide: true })
  if (result.error) throw result.error
  assert(result.status === 0, "candidate_command_failed: " + command + " " + args.join(" ") + " (" + (result.status ?? result.signal) + ")")
}

export function windowsOperations(root, ownershipFile, { creatorRoot = process.env.CODEVALANCHE_CANDIDATE_ROOT, slotScript = buildSlotScript } = {}) {
  assert(creatorRoot && path.isAbsolute(creatorRoot), "Set CODEVALANCHE_CANDIDATE_ROOT to the prepared build directory")
  const env = buildCodevalancheDesktopBuildEnvironments({ sourceEnv: process.env }).baseBuildEnv
  const requestedTarget = readWindowsEnvValue(env, "CARGO_TARGET_DIR")
  for (const key of Object.keys(env)) {
    if (["CODEVALANCHE_PLAYLIST_BUILD", "CODEVALANCHE_DESKTOP_ALLOW_DIRTY_LOCAL_BUILD",
      "CODEVALANCHE_DESKTOP_RELEASE_CHANNEL", "CODEVALANCHE_DESKTOP_BUILD_LABEL", "CARGO_TARGET_DIR",
      "CARGO_BUILD_JOBS"].includes(key.toUpperCase())) delete env[key]
  }
  return {
    freeBytes() {
      const stats = statfsSync(creatorRoot)
      return Number(stats.bavail) * Number(stats.bsize)
    },
    build({ buildOutput, evidenceDirectory }) {
      const slot = requestedTarget && path.isAbsolute(requestedTarget)
        && ["_build", "_build2"].find(name => samePath(path.join(creatorRoot, name), requestedTarget))
      assert(slot, "candidate_invalid_build_slot: set CARGO_TARGET_DIR to Creator\\_build or Creator\\_build2")
      const target = path.join(creatorRoot, slot)
      assert(lstatSync(target, { throwIfNoEntry: false })?.isDirectory() && samePath(target, realpathSync(target)),
        "candidate_invalid_build_slot: " + target)
      assert(samePath(path.parse(root).root, path.parse(target).root), "candidate_worktree_must_share_build_volume")
      const owner = checkpoint(ownershipFile)
      if (lstatSync(buildOutput, { throwIfNoEntry: false })) {
        assert(owner?.root === root && samePath(buildOutput, realpathSync(buildOutput)), "candidate_refuses_unowned_build_output")
      } else {
        writeJson(ownershipFile, { root })
      }
      const dependencyRoot = path.join(root, "node_modules")
      const dependencies = lstatSync(dependencyRoot, { throwIfNoEntry: false })
      assert(!dependencies || (dependencies.isDirectory() && samePath(dependencyRoot, realpathSync(dependencyRoot))),
        "candidate_dependency_root_is_not_local")
      const npm = readWindowsEnvValue(env, "npm_execpath") ?? path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")
      const buildLog = path.join(evidenceDirectory, "build-process-" + randomUUID())
      run("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", slotScript,
        "-CreatorRoot", creatorRoot, "-Slot", slot, "-NodeExecutable", process.execPath, "-NpmCli", npm,
        "-EvidenceDirectory", buildLog], root, { ...env, CARGO_TARGET_DIR: target, CARGO_BUILD_JOBS: "8" })
    },
    scan(input) {
      const fromBuild = checkpoint(path.join(input.buildOutput, DEFENDER_SCAN_RECEIPT_FILE_NAME))
      return cleanScan(fromBuild, input) ? fromBuild : scanInstallerWithDefender({ installer: input.installer, env })
    },
    bench({ installer, outputDirectory }) {
      run("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", benchScript, "-Installer", installer,
        "-Scenarios", scenarioName, "-OutputDirectory", outputDirectory], root, env)
    },
  }
}

export async function runFoundationCandidate({ root, output, branch, baseCommit, version: requestedVersion, operations }) {
  const started = Date.now()
  root = realpathSync(root)
  output = path.resolve(output)
  const git = makeGit(root)
  assert(!assertCodevalancheDesktopGitSourceRoot(root, process.env).sourcePrefix, "candidate_requires_repository_root")
  assert(typeof branch === "string" && branch && /^[a-f0-9]{40}$/u.test(baseCommit)
    && git("rev-parse", "--verify", baseCommit + "^{commit}").trim() === baseCommit, "candidate_requires_branch_and_full_base_commit")
  assert(typeof requestedVersion === "string", "candidate_requires_version")
  const mode = operations ? "fixture" : "real"
  if (!operations) {
    assert(process.platform === "win32", "candidate_requires_windows")
    assert(existsSync(path.join(root, benchScript)) && existsSync(path.join(root, "scripts/installer-bench/guest.ps1")),
      "candidate_waits_for_integrated_f2")
  }
  assert(path.relative(root, output).startsWith(".." + path.sep) || path.isAbsolute(path.relative(root, output)),
    "candidate_evidence_must_be_outside_checkout")
  const control = path.join(root, ".codex-temp", "foundation-candidate")
  assert(!lstatSync(path.dirname(control), { throwIfNoEntry: false })
    || samePath(path.dirname(control), realpathSync(path.dirname(control))), "candidate_control_parent_is_a_link")
  mkdirSync(control, { recursive: true })
  assert(samePath(control, realpathSync(control)), "candidate_control_is_a_link")
  const unlock = lease(control)
  try {
    const ownerFile = path.join(control, "build-owner.json")
    const directory = path.join(output, mode, hash(root).slice(0, 16), baseCommit, hash(requestedVersion).slice(0, 16))
    mkdirSync(directory, { recursive: true })
    assert(samePath(directory, realpathSync(directory)), "candidate_evidence_is_a_link")
    const buildOutput = mode === "real" ? path.join(root, "dist-tauri") : path.join(directory, "fixture-build")
    if (mode === "real" && lstatSync(buildOutput, { throwIfNoEntry: false })) {
      assert(checkpoint(ownerFile)?.root === root && samePath(buildOutput, realpathSync(buildOutput)), "candidate_refuses_unowned_build_output")
    }
    const { commit, version } = sourceVersion(root, git, branch, baseCommit, requestedVersion, directory)
    const reportFile = path.join(directory, "result.json")
    const report = checkpoint(reportFile)
    const reusable = report?.schema === schema && report.mode === mode && report.commit === commit && report.version === version ? report : null
    const result = { schema, mode, baseCommit, branch, commit, version, status: "running", stages: { source: { status: "passed" } } }
    const persist = () => writeJson(reportFile, { ...result, elapsedMs: Date.now() - started })
    const input = { buildOutput, commit, version }
    const ops = operations ?? windowsOperations(root, ownerFile)
    let activeStage = "build"
    try {
      let measured
      if (reusable?.stages?.build?.status === "passed") {
        try { measured = await checkBuild(input) } catch { /* Incomplete or changed builder output must be rebuilt. */ }
      }
      const reuseBuild = measured && JSON.stringify(measured) === JSON.stringify(reusable.installer)
      if (!reuseBuild) {
        persist()
        if (ops.freeBytes) {
          const free = await ops.freeBytes()
          assert(free >= CANDIDATE_MIN_FREE_BYTES, "candidate_disk_below_25_gib: " + (Math.floor(free / 1024 ** 3 * 10) / 10).toFixed(1) + " GiB free")
        }
        await ops.build({ ...input, evidenceDirectory: directory })
        assert(git("rev-parse", "HEAD").trim() === commit && !git("status", "--porcelain"), "candidate_source_changed_during_build")
        measured = await checkBuild(input)
      }
      Object.assign(input, measured)
      result.installer = measured
      result.stages.build = { status: "passed", reused: Boolean(reuseBuild), channel: measured.channel, payload: "native", output: buildOutput }
      result.stages.payload = { status: "passed", receipt: path.join(buildOutput, artifactFile) }
      result.stages.native = { status: "passed", inventory: path.join(buildOutput, inventoryFile), observations: path.join(buildOutput, observationsFile) }
      result.stages.sha = { status: "passed", sha256: input.sha256, sha512: input.sha512, sizeBytes: input.sizeBytes }
      if (reuseBuild && reusable.stages.bench?.status === "passed") result.stages.bench = reusable.stages.bench
      persist()

      activeStage = "scan"
      const oldScan = reuseBuild && reusable.stages.scan?.receipt
      const reuseScan = cleanScan(oldScan, input)
      const receipt = reuseScan ? oldScan : await ops.scan(input)
      result.stages.scan = { status: cleanScan(receipt, input) ? "passed" : "failed", reused: reuseScan, receipt }
      assert(result.stages.scan.status === "passed", "candidate_defender_scan_not_clean_and_current")
      persist()

      activeStage = "bench"
      const oldBench = reuseBuild && reusable.stages.bench
      let bench
      const benchRelative = oldBench?.summary && path.relative(directory, oldBench.summary)
      if (oldBench?.status === "passed" && /^bench-[a-f0-9-]{36}[\\/]summary\.json$/u.test(benchRelative)) {
        try {
          const current = readBench(path.dirname(oldBench.summary), input)
          if (current.singleInstance && JSON.stringify(current.evidenceSha256) === JSON.stringify(oldBench.evidenceSha256)) bench = current
        } catch { /* Empty, changed or interrupted evidence requires a new bench output directory. */ }
      }
      const reuseBench = Boolean(bench)
      if (!bench) {
        const outputDirectory = path.join(directory, "bench-" + randomUUID())
        result.stages.bench = { status: "running", outputDirectory }
        persist()
        await ops.bench({ ...input, outputDirectory })
        bench = readBench(outputDirectory, input)
      }
      const { singleInstanceIssues, ...benchEvidence } = bench
      result.stages.bench = { status: "passed", reused: reuseBench, ...benchEvidence }

      activeStage = "singleInstance"
      const finalInstaller = await installerHashes(input.installer)
      assert(finalInstaller.sha256 === input.sha256 && git("rev-parse", "HEAD").trim() === commit && !git("status", "--porcelain"),
        "candidate_source_or_installer_changed_during_bench")
      result.stages.singleInstance = bench.singleInstance ? { status: "passed" }
        : { status: "blocked", reason: "f2_single_instance_witness_missing_or_invalid", issues: singleInstanceIssues }
      result.status = bench.singleInstance ? "passed" : "blocked"
      persist()
      const receiptFile = path.join(directory, CANDIDATE_RECEIPT_FILE)
      writeFileSync(receiptFile, candidateReceiptRo(result))
      return { ...result, reportFile, receiptFile, elapsedMs: Date.now() - started }
    } catch (error) {
      result.status = "failed"
      result.stages[activeStage] = { ...result.stages[activeStage], status: "failed", reason: error.message }
      persist()
      writeFileSync(path.join(directory, CANDIDATE_RECEIPT_FILE), candidateReceiptRo(result))
      throw new Error(error.message + " (evidence: " + reportFile + ")", { cause: error })
    }
  } finally {
    unlock()
  }
}

export const CANDIDATE_RECEIPT_FILE = "CHITANTA.md"

const STAGE_RO = { build: "construire", scan: "scanarea Defender a instalatorului", bench: "banca din Windows Sandbox", singleInstance: "a doua pornire" }
const STOP_RO = [
  [/candidate_disk_below_25_gib: ([\d.]+)/u, m => `Nu e destul loc pe disc: ${m[1]} GiB liberi, trebuie cel puțin 25. Build-ul nu a pornit. Eliberează spațiu și pornește din nou.`],
  [/payload_path_budget_changed_for_release/u, () => "Lungimea căilor din pachet s-a schimbat (alt folder de build). Fișierul desktop/src-tauri/payload-path-budget.generated.nsh trebuie comis, apoi build-ul se reia din copia curată."],
  [/candidate_defender_scan_not_clean_and_current/u, () => "Defender nu a confirmat că instalatorul e curat și scanat cu semnături la zi. Nu se instalează."],
  [/candidate_source(?:_or_installer)?_changed_during_(?:build|bench)/u, () => "Codul sau instalatorul s-a schimbat în timpul probei. Se reia de la capăt."],
  [/candidate_bench_result_missing_or_mismatched|candidate_invalid_bench_attempt/u, () => "Banca din Sandbox nu a trecut toate cele 5 încercări."],
  [/candidate_dependency_root_is_not_local/u, () => "node_modules din copia de build e o legătură spre alt folder; build-ul cere un node_modules real."],
]

/** Tipar 15: the candidate's verdict in plain Romanian for Maintainer, next to result.json. Codes stay in result.json. */
export function candidateReceiptRo(result) {
  const lines = [`# Chitanța versiunii ${displayCodevalancheDesktopVersion(result.version ?? "") || result.version}`, ""]
  lines.push(`- Commit: \`${String(result.commit ?? "").slice(0, 10)}\``)
  if (result.installer?.sha256) lines.push(`- Instalator: \`${path.basename(result.installer.installer ?? "")}\`, sha256 \`${result.installer.sha256.slice(0, 12)}…\``)
  const scan = result.stages.scan?.status
  if (scan) lines.push(`- Defender pe instalator: ${scan === "passed" ? "curat" : "NECONFIRMAT"}`)
  const bench = result.stages.bench
  if (bench?.score) lines.push(`- Banca din Sandbox: ${bench.score} încercări trecute`)
  if (Array.isArray(bench?.defenderInstalled)) {
    const clean = bench.defenderInstalled.filter(value => value === "clean").length
    lines.push(clean === bench.defenderInstalled.length
      ? `- Defender pe aplicația instalată: curat în toate cele ${clean} încercări`
      : `- Defender pe aplicația instalată: curat în ${clean} din ${bench.defenderInstalled.length}, NEDOVEDIT în rest (${[...new Set(bench.defenderInstalled.filter(value => value !== "clean"))].join(", ")})`)
  }
  if (result.stages.singleInstance?.status) lines.push(`- A doua pornire deschide aceeași fereastră: ${result.stages.singleInstance.status === "passed" ? "da" : "NEDOVEDIT"}`)
  lines.push("")
  if (result.status === "passed") {
    lines.push("**Verdict: gata de instalat.** Instalarea pornește doar după ce scrii „da, instalează” în firul de publicare.")
  } else {
    const [stage, row] = Object.entries(result.stages).find(([, value]) => value?.status === "failed" || value?.status === "blocked") ?? []
    const reason = String(row?.reason ?? "")
    const known = STOP_RO.map(([pattern, say]) => { const m = pattern.exec(reason); return m && say(m) }).find(Boolean)
    lines.push(`**Verdict: oprit la ${STAGE_RO[stage] ?? stage ?? "pregătire"}.** ${known ?? "Motivul exact e în result.json, pentru agent."}`)
  }
  return lines.join("\n") + "\n"
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2)
    const names = new Set(["branch", "base", "version", "output"])
    const options = {}
    for (let index = 0; index < args.length; index += 2) {
      const key = args[index].slice(2)
      assert(args[index].startsWith("--") && names.delete(key) && args[index + 1] && !args[index + 1].startsWith("--"),
        "usage: node scripts/release/foundation-candidate.mjs --branch BRANCH --base SHA --version VERSION --output DIRECTORY")
      options[key] = args[index + 1]
    }
    assert(names.size === 0, "candidate_requires_branch_base_version_and_output")
    const result = await runFoundationCandidate({ root: process.cwd(), output: options.output, branch: options.branch, baseCommit: options.base, version: options.version })
    console.log(JSON.stringify({ mode: result.mode, status: result.status, commit: result.commit, version: result.version, channel: result.stages.build.channel,
      reportFile: result.reportFile, receiptFile: result.receiptFile, elapsedMs: result.elapsedMs }))
    process.exitCode = result.status === "passed" ? 0 : 1
  } catch (error) {
    console.error("[foundation-candidate] " + error.message)
    process.exitCode = 1
  }
}
