import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheWindowsInstallerInvocation,
  buildCodevalancheWindowsInstallerMatrixPlan,
  createCodevalancheWindowsInstallerProcessAdapter,
  executeCodevalancheWindowsInstallerScenario,
  parseCodevalancheWindowsInstallerMatrixArgs,
  runCodevalancheWindowsInstallerMatrix,
  verifyCodevalancheWindowsInstallerMatrixEvidence,
} from "../../scripts/codevalanche-windows-installer-matrix.mjs"

const repoRoot = process.cwd()
const pathBudgetSource = fs.readFileSync(
  path.join(repoRoot, "desktop", "src-tauri", "payload-path-budget.generated.nsh"),
  "utf8",
)
const livePathBudgetMatch = pathBudgetSource.match(
  /!define CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH\s+(\d+)/u,
)
assert.ok(livePathBudgetMatch, "generated payload path budget is missing")
const liveInstallRootBudget = Number(livePathBudgetMatch[1])
const originalFixtureTemp = tmpdir()
const retainedFixtures = new Set<string>()
let fixtureParent = originalFixtureTemp
if (process.platform === "win32" && path.join(fixtureParent, "cvm-XXXXXX", "m", "s4", "c p").length > liveInstallRootBudget) {
  // Only this approved task's build-output tree may hold the short fixtures.
  // Realpath refuses aliases; shortening the spelling cannot bypass the budget.
  const approvedTarget = path.resolve(repoRoot, "../..", "_cargo-target-fn7")
  assert.equal(path.resolve(process.env.CARGO_TARGET_DIR ?? ""), approvedTarget)
  assert.equal(fs.realpathSync.native(approvedTarget), approvedTarget)
  fixtureParent = path.join(approvedTarget, "t")
  fs.mkdirSync(fixtureParent, { recursive: true })
  assert.equal(fs.realpathSync.native(fixtureParent), fixtureParent)
  assert.ok(path.join(fixtureParent, "cvm-XXXXXX", "m", "s4", "c p").length <= liveInstallRootBudget)
  // The real matrix's allowed-sandbox check reads tmpdir() dynamically.
  process.env.TMP = fixtureParent
  process.env.TEMP = fixtureParent
}

function strictlyWithin(root: string, target: string) {
  const relative = path.relative(root, target)
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function removeFixtureEntry(target: string, options: { recursive?: boolean; force?: boolean } = {}) {
  const absolute = path.resolve(target)
  const retainedRoot = [...retainedFixtures].find(root => absolute === root || strictlyWithin(root, absolute))
  if (!retainedRoot) {
    fs.rmSync(target, options)
    return
  }
  // Keep every byte of the short fixture. A mock uninstall/removal archives an
  // entry outside its observed payload tree, with exactly the same absent-path
  // effect; the final cleanup retains the whole fixture for inspection.
  if (absolute === retainedRoot) return
  if (!fs.existsSync(absolute) && options.force) return
  const source = fs.realpathSync.native(absolute)
  assert.ok(strictlyWithin(retainedRoot, source), "mock removal cannot leave its fresh fixture")
  const archive = fs.mkdtempSync(path.join(retainedRoot, "retained-"))
  const destination = path.join(archive, path.basename(absolute))
  assert.ok(strictlyWithin(retainedRoot, fs.realpathSync.native(archive)))
  assert.ok(strictlyWithin(retainedRoot, destination))
  assert.equal(fs.existsSync(destination), false, "archive moves never overwrite")
  fs.renameSync(source, destination)
}

function fixture() {
  const root = fs.mkdtempSync(path.join(fixtureParent, "cvm-"))
  if (fixtureParent !== originalFixtureTemp) {
    assert.equal(fs.realpathSync.native(root), root)
    retainedFixtures.add(root)
  }
  const installerPath = path.join(root, "r.exe")
  const buildReceiptPath = path.join(root, "r.json")
  const matrixRoot = path.join(root, "m")
  const bytes = Buffer.from("rehearsal installer fixture", "utf8")
  fs.writeFileSync(installerPath, bytes)
  const buildReceipt = {
    schema: "codevalanche.desktop.tauri-build-receipt@1",
    releaseBindable: false,
    rehearsal: true,
    installIdentity: "rehearsal",
    installer: {
      path: installerPath,
      fileName: path.basename(installerPath),
      sizeBytes: bytes.length,
      sha512: crypto.createHash("sha512").update(bytes).digest("base64"),
    },
  }
  const writeBuildReceipt = (value = buildReceipt) => {
    fs.writeFileSync(buildReceiptPath, `${JSON.stringify(value, null, 2)}\n`, "utf8")
  }
  writeBuildReceipt()
  return { root, installerPath, buildReceiptPath, buildReceipt, matrixRoot, writeBuildReceipt }
}

function writeJson(filePath: string, value: unknown) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8")
}

function rewriteEvidenceAndDigest(result: {
  evidencePath: string
  summaryDigestPath: string
}, evidence: Record<string, unknown>) {
  writeJson(result.evidencePath, evidence)
  const digest = JSON.parse(fs.readFileSync(result.summaryDigestPath, "utf8"))
  digest.evidenceSha256 = crypto.createHash("sha256").update(fs.readFileSync(result.evidencePath)).digest("hex")
  writeJson(result.summaryDigestPath, digest)
}

test("Windows installer matrix binds eight isolated scenarios to one rehearsal artifact", (t) => {
  const value = fixture()
  t.after(() => removeFixtureEntry(value.root, { recursive: true, force: true }))

  const plan = buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
    realInstallRoot: path.join(value.root, "real-install-control"),
    realUserDataRoot: path.join(value.root, "real-user-data-control"),
  })

  assert.deepEqual(plan.scenarios.map((scenario: { id: string }) => scenario.id), [
    "fresh_install",
    "electron_to_tauri_upgrade",
    "tauri_to_tauri_upgrade",
    "custom_path",
    "long_path_refusal",
    "locked_files_refusal",
    "uninstall_preserves_user_data",
    "isolated_rehearsal_identity",
  ])
  assert.equal(plan.artifact.installIdentity, "rehearsal")
  assert.equal(plan.artifact.releaseBindable, false)
  assert.equal(plan.artifact.sha512, crypto.createHash("sha512")
    .update(fs.readFileSync(value.installerPath)).digest("base64"))
  assert.deepEqual(plan.scenarios.map((scenario: { root: string }) => path.basename(scenario.root)),
    ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"])
  assert.equal(plan.pathBudget.maxInstallRootLength, liveInstallRootBudget)
  assert.equal(plan.scenarios.filter((scenario: { id: string }) => scenario.id !== "long_path_refusal")
    .every((scenario: { installDir: string }) => scenario.installDir.length <= liveInstallRootBudget), true)
  assert.equal(plan.scenarios.find((scenario: { id: string }) => scenario.id === "long_path_refusal")
    ?.installDir.length, liveInstallRootBudget + 1)
  assert.equal(plan.artifact.path, plan.artifact.stagedPath)
  assert.notEqual(plan.artifact.path, value.installerPath)
  assert.equal(fs.readFileSync(plan.artifact.stagedPath).equals(fs.readFileSync(value.installerPath)), true)
})

test("matrix refuses any artifact or invocation that can target the production installation", (t) => {
  const value = fixture()
  t.after(() => removeFixtureEntry(value.root, { recursive: true, force: true }))

  value.writeBuildReceipt({
    ...value.buildReceipt,
    installIdentity: "production",
    rehearsal: false,
    releaseBindable: true,
  })
  assert.throws(() => buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
  }), /production_identity_refused/u)

  value.writeBuildReceipt()
  assert.throws(() => buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: false,
  }), /install_not_authorized/u)

  assert.throws(() => buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: path.join(value.root, "real-install", "nested"),
    allowInstall: true,
    realInstallRoot: path.join(value.root, "real-install"),
  }), /root_overlaps_real_install/u)

  assert.throws(() => buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: path.join(repoRoot, "unsafe-installer-matrix-root"),
    allowInstall: true,
    allowedSandboxRoots: [repoRoot],
  }), /root_outside_allowed_sandbox/u)
})

test("matrix rejects junction traversal and detects protected-root overlap physically", {
  skip: process.platform !== "win32",
}, (t) => {
  const value = fixture()
  const scratchRoot = fs.mkdtempSync(path.join(repoRoot, "scratchpad", "matrix-boundary-"))
  t.after(() => removeFixtureEntry(value.root, { recursive: true, force: true }))
  t.after(() => removeFixtureEntry(scratchRoot, { recursive: true, force: true }))
  const escape = path.join(scratchRoot, "escape")
  const alias = path.join(scratchRoot, "alias")
  try {
    fs.symlinkSync(path.join(repoRoot, "tests"), escape, "junction")
    fs.symlinkSync(scratchRoot, alias, "junction")
  } catch (error) {
    t.skip(`junction creation unavailable: ${String(error)}`)
    return
  }

  assert.throws(() => buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: path.join(escape, "matrix"),
    allowInstall: true,
  }), /root_reparse_point_refused/u)

  assert.throws(() => buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: path.join(scratchRoot, "m"),
    allowInstall: true,
    realInstallRoot: path.join(alias, "m"),
  }), /root_overlaps_real_install/u)
})

test("matrix refuses a candidate whose bytes disagree with its build receipt", (t) => {
  const value = fixture()
  t.after(() => removeFixtureEntry(value.root, { recursive: true, force: true }))
  value.writeBuildReceipt({
    ...value.buildReceipt,
    installer: { ...value.buildReceipt.installer, sha512: Buffer.alloc(64).toString("base64") },
  })

  assert.throws(() => buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
  }), /installer_sha512_mismatch/u)
})

test("scenario refuses a replaced source artifact after planning before installer spawn", async (t) => {
  const value = fixture()
  t.after(() => removeFixtureEntry(value.root, { recursive: true, force: true }))
  const plan = buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
  })
  fs.writeFileSync(value.installerPath, Buffer.alloc(plan.artifact.sizeBytes, 0x78))
  let spawnCount = 0
  const outcome = await executeCodevalancheWindowsInstallerScenario({
    scenario: plan.scenarios[0],
    artifact: plan.artifact,
    plan,
    processAdapter: {
      run() {
        spawnCount += 1
        return { status: 0 }
      },
      readUninstallEntry() { return null },
    },
  })

  assert.equal(outcome.ok, false)
  assert.equal(outcome.reason, "artifact_source_sha512_mismatch")
  assert.equal(spawnCount, 0)
})

test("scenario reverifies staged bytes before every later installer spawn", async (t) => {
  const value = fixture()
  t.after(() => removeFixtureEntry(value.root, { recursive: true, force: true }))
  const plan = buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
  })
  const registry = new Map<string, Record<string, string>>()
  let spawnCount = 0
  const adapter = {
    run(command: string, args: string[]) {
      spawnCount += 1
      if (path.basename(command).toLowerCase() === "uninstall.exe") {
        const installDir = path.dirname(command)
        removeFixtureEntry(installDir, { recursive: true, force: true })
        registry.delete(plan.artifact.uninstallGuid)
        return { status: 0 }
      }
      const installDir = args.at(-1)?.slice(3) ?? ""
      fs.mkdirSync(path.join(installDir, "resources", "app", ".next", "standalone"), { recursive: true })
      fs.writeFileSync(path.join(installDir, "Codevalanche.exe"), "app")
      fs.writeFileSync(path.join(installDir, "uninstall.exe"), "uninstall")
      fs.writeFileSync(path.join(installDir, "resources", "app", ".next", "standalone", "server.js"), "server")
      registry.set(plan.artifact.uninstallGuid, { InstallLocation: installDir })
      return { status: 0 }
    },
    readUninstallEntry(guid: string) { return registry.get(guid) ?? null },
  }
  const first = await executeCodevalancheWindowsInstallerScenario({
    scenario: plan.scenarios[0], artifact: plan.artifact, plan, processAdapter: adapter,
  })
  assert.equal(first.ok, true)
  assert.equal(spawnCount, 2)

  fs.writeFileSync(plan.artifact.stagedPath, Buffer.alloc(plan.artifact.sizeBytes, 0x79))
  const second = await executeCodevalancheWindowsInstallerScenario({
    scenario: plan.scenarios[1], artifact: plan.artifact, plan, processAdapter: adapter,
  })
  assert.equal(second.ok, false)
  assert.equal(second.reason, "artifact_staged_sha512_mismatch")
  assert.equal(spawnCount, 2)
})

test("matrix requires an exact non-release receipt and an unused scratch root", (t) => {
  const value = fixture()
  t.after(() => removeFixtureEntry(value.root, { recursive: true, force: true }))

  value.writeBuildReceipt({ ...value.buildReceipt, schema: "some-other-receipt" })
  assert.throws(() => buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
  }), /build_receipt_schema_invalid/u)

  value.writeBuildReceipt({ ...value.buildReceipt, releaseBindable: true })
  assert.throws(() => buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
  }), /release_bindable_artifact_refused/u)

  value.writeBuildReceipt({
    ...value.buildReceipt,
    installer: { ...value.buildReceipt.installer, path: path.join(value.root, "other.exe") },
  })
  assert.throws(() => buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
  }), /installer_path_mismatch/u)

  value.writeBuildReceipt({
    ...value.buildReceipt,
    installer: { ...value.buildReceipt.installer, fileName: "another.exe" },
  })
  assert.throws(() => buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
  }), /installer_name_mismatch/u)

  value.writeBuildReceipt({
    ...value.buildReceipt,
    installer: { ...value.buildReceipt.installer, sizeBytes: value.buildReceipt.installer.sizeBytes + 1 },
  })
  assert.throws(() => buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
  }), /installer_size_mismatch/u)

  value.writeBuildReceipt()
  fs.mkdirSync(value.matrixRoot, { recursive: true })
  fs.writeFileSync(path.join(value.matrixRoot, "unrelated.txt"), "occupied", "utf8")
  assert.throws(() => buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
  }), /root_not_empty/u)
})

test("matrix writes one hash-bound receipt per isolated scenario and detects tampering", async (t) => {
  const value = fixture()
  t.after(() => removeFixtureEntry(value.root, { recursive: true, force: true }))
  const calls: Array<{ id: string; root: string }> = []

  const result = await runCodevalancheWindowsInstallerMatrix({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
    realInstallRoot: path.join(value.root, "real-install-control"),
    realUserDataRoot: path.join(value.root, "real-user-data-control"),
    processAdapter: {
      run() {
        throw new Error("process adapter run must stay behind the injected scenario executor")
      },
      readUninstallEntry() { return null },
    },
    executeScenario: async ({ scenario, artifact }: {
      scenario: { id: string; root: string }
      artifact: { path: string }
    }) => {
      calls.push({ id: scenario.id, root: scenario.root })
      fs.mkdirSync(scenario.root, { recursive: true })
      fs.writeFileSync(path.join(scenario.root, "executor-marker.json"), `${JSON.stringify({
        id: scenario.id,
        artifact: artifact.path,
      })}\n`, "utf8")
      return { ok: true, checks: { executorMarker: true } }
    },
  })

  assert.equal(result.evidence.ok, true)
  assert.deepEqual(calls.map((call) => call.id), result.plan.scenarios.map((scenario) => scenario.id))
  assert.equal(new Set(calls.map((call) => call.root)).size, 8)
  assert.equal(result.evidence.scenarioReceipts.length, 8)
  for (const receipt of result.evidence.scenarioReceipts) {
    assert.match(receipt.receiptPath, /^receipts\/[a-z_]+\.json$/u)
    assert.match(receipt.receiptSha256, /^[a-f0-9]{64}$/u)
    assert.equal(fs.existsSync(path.join(result.plan.evidenceRoot, receipt.receiptPath)), true)
  }
  assert.deepEqual(verifyCodevalancheWindowsInstallerMatrixEvidence({
    evidencePath: result.evidencePath,
  }), { ok: true, errors: [] })
  assert.equal(fs.existsSync(result.summaryDigestPath), true)

  const first = result.evidence.scenarioReceipts[0]
  const firstReceiptPath = path.join(result.plan.evidenceRoot, first.receiptPath)
  const originalReceipt = fs.readFileSync(firstReceiptPath)
  const originalEvidence = fs.readFileSync(result.evidencePath)
  const originalDigest = fs.readFileSync(result.summaryDigestPath)
  const restore = () => {
    fs.writeFileSync(firstReceiptPath, originalReceipt)
    fs.writeFileSync(result.evidencePath, originalEvidence)
    fs.writeFileSync(result.summaryDigestPath, originalDigest)
  }
  const tamperReceipt = (mutate: (receipt: Record<string, any>) => void) => {
    restore()
    const receipt = JSON.parse(fs.readFileSync(firstReceiptPath, "utf8"))
    mutate(receipt)
    writeJson(firstReceiptPath, receipt)
    const evidence = JSON.parse(fs.readFileSync(result.evidencePath, "utf8"))
    evidence.scenarioReceipts[0].receiptSha256 = crypto.createHash("sha256")
      .update(fs.readFileSync(firstReceiptPath)).digest("hex")
    rewriteEvidenceAndDigest(result, evidence)
    return verifyCodevalancheWindowsInstallerMatrixEvidence({ evidencePath: result.evidencePath })
  }

  fs.appendFileSync(firstReceiptPath, "tampered\n", "utf8")
  const tampered = verifyCodevalancheWindowsInstallerMatrixEvidence({
    evidencePath: result.evidencePath,
  })
  assert.equal(tampered.ok, false)
  assert.deepEqual(tampered.errors, [`scenario_receipt_sha256_mismatch:${first.id}`])

  restore()
  let evidence = JSON.parse(fs.readFileSync(result.evidencePath, "utf8"))
  evidence.ok = false
  rewriteEvidenceAndDigest(result, evidence)
  assert.equal(verifyCodevalancheWindowsInstallerMatrixEvidence({ evidencePath: result.evidencePath })
    .errors.includes("evidence_ok_mismatch"), true)

  restore()
  evidence = JSON.parse(fs.readFileSync(result.evidencePath, "utf8"))
  evidence.planSha256 = "0".repeat(64)
  rewriteEvidenceAndDigest(result, evidence)
  assert.equal(verifyCodevalancheWindowsInstallerMatrixEvidence({ evidencePath: result.evidencePath })
    .errors.includes("evidence_plan_sha256_mismatch"), true)

  assert.equal(tamperReceipt((receipt) => { receipt.id = "custom_path" })
    .errors.includes(`scenario_receipt_id_mismatch:${first.id}`), true)
  assert.equal(tamperReceipt((receipt) => { receipt.result.ok = false })
    .errors.includes(`scenario_receipt_status_result_mismatch:${first.id}`), true)
  assert.equal(tamperReceipt((receipt) => { receipt.artifact.stagedSha512 = "x" })
    .errors.includes(`scenario_receipt_artifact_mismatch:${first.id}`), true)

  restore()
  fs.appendFileSync(result.evidencePath, " ", "utf8")
  assert.equal(verifyCodevalancheWindowsInstallerMatrixEvidence({ evidencePath: result.evidencePath })
    .errors.includes("evidence_sha256_mismatch"), true)
})

test("matrix evidence fails when the production uninstall identity changes during rehearsal", async (t) => {
  const value = fixture()
  t.after(() => removeFixtureEntry(value.root, { recursive: true, force: true }))
  let productionEntry = {
    values: [
      { name: "DisplayName", kind: "String", value: "Codevalanche" },
      { name: "ReviewOnlyValue", kind: "String", value: "before" },
    ],
  }
  let executions = 0
  const processAdapter = {
    run() {
      throw new Error("process adapter run must stay behind the injected scenario executor")
    },
    readUninstallEntry(guid: string) {
      return guid === "ea2317f8-f722-5812-9850-4dffeedd924d" ? productionEntry : null
    },
  }

  const result = await runCodevalancheWindowsInstallerMatrix({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
    processAdapter,
    executeScenario: async () => {
      executions += 1
      if (executions === 1) {
        productionEntry = {
          values: [
            { name: "DisplayName", kind: "String", value: "Codevalanche" },
            { name: "ReviewOnlyValue", kind: "String", value: "after" },
          ],
        }
      }
      return { ok: true }
    },
  })

  assert.equal(result.evidence.scenarioReceipts[0].status, "FAIL")
  assert.equal(result.evidence.controls.productionUninstallEntryChecks.length, 8)
  assert.equal(result.evidence.controls.productionUninstallEntryChecks.every(
    (check: { unchanged: boolean }) => check.unchanged === false,
  ), true)
  assert.equal(result.evidence.controls.productionUninstallEntryUnchanged, false)
  assert.equal(result.evidence.ok, false)
})

test("installer invocation pins /D last and redirects every profile path into the scenario", () => {
  const scenarioRoot = path.resolve("scratchpad", "installer matrix invocation")
  const installDir = path.join(scenarioRoot, "Custom Path With Spaces")
  const invocation = buildCodevalancheWindowsInstallerInvocation({
    installerPath: path.join(scenarioRoot, "candidate.exe"),
    installDir,
    scenarioRoot,
    extraArgs: ["--force-run"],
    baseEnv: {
      SYSTEMROOT: "C:\\Windows",
      APPDATA: "C:\\Users\\owner\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\owner\\AppData\\Local",
      USERPROFILE: "C:\\Users\\owner",
    },
  })

  assert.deepEqual(invocation.args, ["/S", "--force-run", `/D=${installDir}`])
  assert.equal(invocation.args.at(-1), `/D=${installDir}`)
  assert.equal(invocation.env.APPDATA, path.join(scenarioRoot, "profile", "AppData", "Roaming"))
  assert.equal(invocation.env.LOCALAPPDATA, path.join(scenarioRoot, "profile", "AppData", "Local"))
  assert.equal(invocation.env.USERPROFILE, path.join(scenarioRoot, "profile"))
  assert.equal(invocation.env.SYSTEMROOT, "C:\\Windows")
  assert.doesNotMatch(JSON.stringify(invocation.env), /C:\\\\Users\\\\owner/u)
})

test("real scenario executor observes all eight transitions through the installer process boundary", async (t) => {
  const value = fixture()
  t.after(() => removeFixtureEntry(value.root, { recursive: true, force: true }))
  const plan = buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
    realInstallRoot: path.join(value.root, "real-install-control"),
    realUserDataRoot: path.join(value.root, "real-user-data-control"),
  })
  const registry = new Map<string, Record<string, string>>()
  const locked = new Set<string>()
  const adapter = {
    run(command: string, args: string[], options: { env: Record<string, string> }) {
      if (path.basename(command).toLowerCase() === "uninstall.exe") {
        const installDir = path.dirname(command)
        removeFixtureEntry(path.join(installDir, "resources"), { recursive: true, force: true })
        for (const name of ["Codevalanche.exe", "Creator Desktop.exe", "uninstall.exe"]) {
          removeFixtureEntry(path.join(installDir, name), { force: true })
        }
        registry.delete(plan.artifact.uninstallGuid)
        return { status: 0, signal: null, error: null, stdout: "", stderr: "" }
      }
      const installDir = args.at(-1)?.slice(3) ?? ""
      assert.equal(path.resolve(command), path.resolve(plan.artifact.stagedPath))
      if (installDir.length > liveInstallRootBudget) {
        return { status: 2, signal: null, error: null, stdout: "", stderr: "path budget" }
      }
      const mainExe = path.join(installDir, "Codevalanche.exe")
      if (locked.has(path.resolve(mainExe))) {
        return { status: 5, signal: null, error: null, stdout: "", stderr: "sharing violation" }
      }
      removeFixtureEntry(path.join(installDir, "resources", "app.asar.unpacked"), { recursive: true, force: true })
      removeFixtureEntry(path.join(installDir, "resources", "app"), { recursive: true, force: true })
      removeFixtureEntry(path.join(installDir, "Creator Desktop.exe"), { force: true })
      fs.mkdirSync(path.join(installDir, "resources", "app", ".next", "standalone"), { recursive: true })
      fs.writeFileSync(mainExe, "tauri exe", "utf8")
      fs.writeFileSync(path.join(installDir, "uninstall.exe"), "uninstaller", "utf8")
      fs.writeFileSync(path.join(installDir, "resources", "app", ".next", "standalone", "server.js"),
        "server", "utf8")
      registry.set(plan.artifact.uninstallGuid, { InstallLocation: installDir })
      assert.equal(options.env.APPDATA.split(path.sep).some((part) => /^s[1-8]$/u.test(part)), true)
      return { status: 0, signal: null, error: null, stdout: "", stderr: "" }
    },
    readUninstallEntry(guid: string) {
      return registry.get(guid) ?? null
    },
    async acquireExclusiveLock(filePath: string) {
      locked.add(path.resolve(filePath))
      return {
        async release() {
          locked.delete(path.resolve(filePath))
        },
      }
    },
  }

  const outcomes = []
  for (const scenario of plan.scenarios) {
    outcomes.push(await executeCodevalancheWindowsInstallerScenario({
      scenario,
      artifact: plan.artifact,
      plan,
      processAdapter: adapter,
    }))
  }

  assert.deepEqual(outcomes.map((outcome) => outcome.ok), Array(8).fill(true))
  assert.equal(registry.has(plan.artifact.uninstallGuid), false)
  assert.equal(registry.has(plan.protectedControls.productionUninstallGuid), false)
})

test("locked-file refusal fails if any installed payload file is removed", async (t) => {
  const value = fixture()
  t.after(() => removeFixtureEntry(value.root, { recursive: true, force: true }))
  const plan = buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
  })
  const registry = new Map<string, Record<string, string>>()
  const locked = new Set<string>()
  const adapter = {
    run(command: string, args: string[]) {
      if (path.basename(command).toLowerCase() === "uninstall.exe") {
        removeFixtureEntry(path.dirname(command), { recursive: true, force: true })
        registry.delete(plan.artifact.uninstallGuid)
        return { status: 0 }
      }
      const installDir = args.at(-1)?.slice(3) ?? ""
      const mainExe = path.join(installDir, "Codevalanche.exe")
      const extraPayload = path.join(installDir, "resources", "app", "payload-b.txt")
      if (locked.has(path.resolve(mainExe))) {
        removeFixtureEntry(extraPayload, { force: true })
        return { status: 5 }
      }
      fs.mkdirSync(path.join(installDir, "resources", "app", ".next", "standalone"), { recursive: true })
      fs.writeFileSync(mainExe, "app")
      fs.writeFileSync(path.join(installDir, "uninstall.exe"), "uninstall")
      fs.writeFileSync(path.join(installDir, "resources", "app", ".next", "standalone", "server.js"), "server")
      fs.writeFileSync(extraPayload, "must survive refusal")
      registry.set(plan.artifact.uninstallGuid, { InstallLocation: installDir })
      return { status: 0 }
    },
    readUninstallEntry(guid: string) { return registry.get(guid) ?? null },
    async acquireExclusiveLock(filePath: string) {
      locked.add(path.resolve(filePath))
      return { async release() { locked.delete(path.resolve(filePath)) } }
    },
  }
  const outcome = await executeCodevalancheWindowsInstallerScenario({
    scenario: plan.scenarios[5], artifact: plan.artifact, plan, processAdapter: adapter,
  })

  assert.equal(outcome.ok, false)
  assert.equal(outcome.checks.payloadTreePreserved, false)
  assert.match(outcome.before.payloadTreeSha256, /^[a-f0-9]{64}$/u)
  assert.notEqual(outcome.before.payloadTreeSha256, outcome.after.payloadTreeSha256)
})

test("scenario executor refuses before spawn when the rehearsal uninstall identity is already occupied", async (t) => {
  const value = fixture()
  t.after(() => removeFixtureEntry(value.root, { recursive: true, force: true }))
  const plan = buildCodevalancheWindowsInstallerMatrixPlan({
    installerPath: value.installerPath,
    buildReceiptPath: value.buildReceiptPath,
    root: value.matrixRoot,
    allowInstall: true,
  })
  let spawnCount = 0
  const outcome = await executeCodevalancheWindowsInstallerScenario({
    scenario: plan.scenarios[0],
    artifact: plan.artifact,
    plan,
    processAdapter: {
      run() {
        spawnCount += 1
        return { status: 0 }
      },
      readUninstallEntry() {
        return { InstallLocation: path.join(value.root, "someone-elses-rehearsal") }
      },
    },
  })

  assert.equal(outcome.ok, false)
  assert.equal(outcome.reason, "rehearsal_uninstall_entry_already_exists")
  assert.equal(spawnCount, 0)
})

test("Windows process adapter reports exit codes, reads absent registry identity, and holds an exclusive lock", {
  skip: process.platform !== "win32",
}, async (t) => {
  const root = fs.mkdtempSync(path.join(repoRoot, "scratchpad", "installer-matrix-adapter-"))
  t.after(() => removeFixtureEntry(root, { recursive: true, force: true }))
  const filePath = path.join(root, "locked.exe")
  fs.writeFileSync(filePath, "locked fixture", "utf8")
  const adapter = createCodevalancheWindowsInstallerProcessAdapter()

  const exit = adapter.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "exit 7"], {
    env: { ...process.env },
    timeoutMs: 15_000,
  })
  assert.equal(exit.status, 7)
  assert.equal(adapter.readUninstallEntry("c0de0000-0000-4000-8000-absent00000"), null)

  const lock = await adapter.acquireExclusiveLock(filePath)
  const probe = () => spawnSync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "$f=[IO.File]::Open($env:LOCK_PROBE,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None);$f.Dispose()",
  ], {
    encoding: "utf8",
    env: { ...process.env, LOCK_PROBE: filePath },
    windowsHide: true,
    timeout: 15_000,
  })
  assert.notEqual(probe().status, 0, "exclusive lock admitted a competing writer")
  await lock.release()
  assert.equal(probe().status, 0, "released lock still blocked the fixture")
})

test("matrix CLI accepts only the explicit artifact, receipt, root, and install authorization", () => {
  assert.deepEqual(parseCodevalancheWindowsInstallerMatrixArgs([
    "--installer", "candidate.exe",
    "--build-receipt", "build.json",
    "--root", "scratchpad/matrix",
    "--allow-install",
  ]), {
    installerPath: "candidate.exe",
    buildReceiptPath: "build.json",
    root: "scratchpad/matrix",
    allowInstall: true,
    help: false,
  })
  assert.throws(
    () => parseCodevalancheWindowsInstallerMatrixArgs(["--installer", "candidate.exe", "--bogus"]),
    /invalid_argument:--bogus/u,
  )
  assert.throws(
    () => parseCodevalancheWindowsInstallerMatrixArgs(["--installer"]),
    /missing_value:--installer/u,
  )
})
