// The Windows Defender gate for unsigned installers (Maintainer, 2 Nov 2026): the
// scan's decisions, run off Windows with an injected MpCmdRun, and the
// publish-side receipt check.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  DEFENDER_SCAN_RECEIPT_FILE_NAME,
  DEFENDER_SCAN_RECEIPT_SCHEMA,
  classifyDefenderScan,
  defenderScanReceiptProblems,
  locateMpCmdRun,
  scanInstallerWithDefender,
} from "../../scripts/release/defender-installer-scan.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), "utf8").replace(/\r\n/gu, "\n")

function fakeInstaller(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "defender-scan-"))
  const file = path.join(dir, "Codevalanche-Desktop-Setup-1.1.9-test.exe")
  fs.writeFileSync(file, "MZ fake installer bytes")
  return file
}

const STATUS_JSON = JSON.stringify({
  AMEngineVersion: "1.1.24090.11",
  AntivirusSignatureVersion: "1.421.100.0",
  AntivirusSignatureLastUpdated: "/Date(1793600000000)/",
  AntivirusEnabled: true,
})

function fakeRun(scanExit: number, scanOutput: string, calls: string[][] = []) {
  return (file: string, args: string[]) => {
    calls.push([file, ...args])
    if (file === "powershell.exe") return { exitCode: 0, output: STATUS_JSON }
    if (args[0] === "-SignatureUpdate") return { exitCode: 0, output: "Signature update finished" }
    return { exitCode: scanExit, output: scanOutput }
  }
}

// Real MpCmdRun output shapes (build PC, 2 Nov 2026, and Microsoft's documented threat list).
const CLEAN_OUTPUT = "Scan starting...\nScan finished.\nScanning C:\\dist-tauri\\x.exe found no threats."
const THREAT_OUTPUT = [
  "Scan starting...", "Scan finished.", "Scanning C:\\dist-tauri\\x.exe found 1 threats.", "",
  "<===========================LIST OF DETECTED THREATS==========================>",
  "----------------------------- Threat information ------------------------------",
  "Threat                  : Trojan:Win32/Wacatac.B!ml",
].join("\n")
const RELATIVE_PATH_FAILURE = "Scan starting...\nCmdTool: Failed with hr = 0x80508023. Check C:\\Users\\x\\AppData\\Local\\Temp\\MpCmdRun.log for more information"

test("a threat needs Defender's threat report, clean needs its 'found no threats'; exit 2 alone is never a threat", () => {
  assert.deepEqual(classifyDefenderScan(0, CLEAN_OUTPUT), { result: "clean" })
  assert.deepEqual(classifyDefenderScan(2, THREAT_OUTPUT), { result: "threat" })
  assert.deepEqual(classifyDefenderScan(0, "Scanning C:\\x.exe found 1 threats."), { result: "threat" })
  assert.deepEqual(classifyDefenderScan(2, RELATIVE_PATH_FAILURE), { result: "error", reason: "mpcmdrun_failed_hr_0x80508023" })
  assert.deepEqual(classifyDefenderScan(2, ""), { result: "error", reason: "exit_2_without_threat_report" })
  assert.deepEqual(classifyDefenderScan(0, "Scan starting..."), { result: "error", reason: "no_clean_confirmation" })
  assert.deepEqual(classifyDefenderScan(null, ""), { result: "error", reason: "unknown_exit_code" })
  assert.deepEqual(classifyDefenderScan(-2147024891, "access denied"), { result: "error", reason: "unknown_exit_code" })
})

test("the newest Defender platform copy wins over the in-box one", () => {
  const present = new Set([
    "C:\\ProgramData\\Microsoft\\Windows Defender\\Platform\\4.18.24090.11-0\\MpCmdRun.exe",
    "C:\\ProgramData\\Microsoft\\Windows Defender\\Platform\\4.18.25010.9-0\\MpCmdRun.exe",
    "C:\\Program Files\\Windows Defender\\MpCmdRun.exe",
  ])
  const located = locateMpCmdRun({ ProgramData: "C:\\ProgramData", ProgramFiles: "C:\\Program Files" }, {
    readdirSync: () => ["4.18.24090.11-0", "4.18.25010.9-0", "Backup"],
    existsSync: (candidate: string) => present.has(candidate),
  })
  assert.equal(located, "C:\\ProgramData\\Microsoft\\Windows Defender\\Platform\\4.18.25010.9-0\\MpCmdRun.exe")
  const inBox = locateMpCmdRun({ ProgramData: "C:\\ProgramData", ProgramFiles: "C:\\Program Files" }, {
    readdirSync: () => { throw new Error("missing") },
    existsSync: (candidate: string) => candidate === "C:\\Program Files\\Windows Defender\\MpCmdRun.exe",
  })
  assert.equal(inBox, "C:\\Program Files\\Windows Defender\\MpCmdRun.exe")
})

test("a clean scan names the exact bytes, the signatures and never remediates", () => {
  const installer = fakeInstaller()
  const calls: string[][] = []
  const receipt = scanInstallerWithDefender({
    installer,
    platform: "win32",
    run: fakeRun(0, CLEAN_OUTPUT, calls),
    locate: () => "C:\\MpCmdRun.exe",
    now: () => new Date(1793600100000),
  })
  assert.equal(receipt.schema, DEFENDER_SCAN_RECEIPT_SCHEMA)
  assert.equal(receipt.result, "clean")
  assert.equal(receipt.signatureUpdate, "updated")
  assert.equal(receipt.tool.signatureVersion, "1.421.100.0")
  assert.equal(receipt.tool.signatureLastUpdated, new Date(1793600000000).toISOString())
  assert.match(receipt.installer.sha256, /^[0-9a-f]{64}$/u)
  const scanCall = calls.find((call) => call.includes("-Scan"))
  assert.deepEqual(scanCall, ["C:\\MpCmdRun.exe", "-Scan", "-ScanType", "3", "-File", installer, "-DisableRemediation"])
})

test("a threat, a missing Defender or another OS is never reported clean", () => {
  const installer = fakeInstaller()
  const threat = scanInstallerWithDefender({ installer, platform: "win32", run: fakeRun(2, THREAT_OUTPUT), locate: () => "C:\\MpCmdRun.exe" })
  assert.equal(threat.result, "threat")
  assert.ok(threat.outputTail.some((line: string) => line.includes("Wacatac")))
  assert.equal(scanInstallerWithDefender({ installer, platform: "win32", run: fakeRun(0, ""), locate: () => null }).result, "unavailable")
  assert.equal(scanInstallerWithDefender({ installer, platform: "linux" }).result, "unavailable")
  assert.equal(scanInstallerWithDefender({ installer, platform: "win32", run: fakeRun(5, "error"), locate: () => "C:\\MpCmdRun.exe" }).result, "error")
  const failed = scanInstallerWithDefender({ installer, platform: "win32", run: fakeRun(2, RELATIVE_PATH_FAILURE), locate: () => "C:\\MpCmdRun.exe" })
  assert.equal(failed.result, "error")
  assert.equal(failed.reason, "mpcmdrun_failed_hr_0x80508023")
})

test("a relative installer path reaches MpCmdRun as an absolute one", (t) => {
  // Beside the working folder, so a relative path to it exists even when the
  // system temp folder is on another drive (path.relative then stays absolute).
  fs.mkdirSync(path.join(process.cwd(), ".creator"), { recursive: true })
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".creator", "defender-scan-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const installer = path.join(dir, "Codevalanche-Desktop-Setup-1.1.9-test.exe")
  fs.writeFileSync(installer, "MZ fake installer bytes")
  const relative = path.relative(process.cwd(), installer)
  assert.equal(path.isAbsolute(relative), false)
  const calls: string[][] = []
  const receipt = scanInstallerWithDefender({ installer: relative, platform: "win32", run: fakeRun(0, CLEAN_OUTPUT, calls), locate: () => "C:\\MpCmdRun.exe" })
  assert.equal(receipt.result, "clean")
  const scanCall = calls.find((call) => call.includes("-Scan"))!
  assert.equal(scanCall[scanCall.indexOf("-File") + 1], installer)
})

test("the command line: a missing installer is inconclusive (2), not a threat (1); a relative path writes the receipt beside the installer", () => {
  const script = path.join(repoRoot, "scripts/release/defender-installer-scan.mjs")
  const missing = spawnSync(process.execPath, [script, "--installer", "dist-tauri/does-not-exist.exe"], { cwd: os.tmpdir(), encoding: "utf8" })
  assert.equal(missing.status, 2, missing.stderr)
  assert.match(missing.stderr, /INCONCLUSIVE: \[defender-scan\] installer missing/u)
  // On Windows this would start a real Defender scan; off Windows it cannot run, so it is inconclusive with a receipt that says so.
  if (process.platform === "win32") return
  const installer = fakeInstaller()
  const relative = spawnSync(process.execPath, [script, "--installer", path.basename(installer), "--no-signature-update"], { cwd: path.dirname(installer), encoding: "utf8" })
  assert.equal(relative.status, 2, relative.stderr)
  const receipt = JSON.parse(fs.readFileSync(path.join(path.dirname(installer), DEFENDER_SCAN_RECEIPT_FILE_NAME), "utf8"))
  assert.equal(receipt.result, "unavailable")
})

test("publish accepts only a fresh clean scan of these bytes with fresh signatures", () => {
  const nowMs = Date.parse("2026-11-02T20:00:00Z")
  const good = {
    schema: DEFENDER_SCAN_RECEIPT_SCHEMA,
    installer: { fileName: "x.exe", sizeBytes: 1, sha256: "a".repeat(64) },
    scannedAt: "2026-11-02T19:30:00Z",
    result: "clean",
    tool: { signatureLastUpdated: "2026-11-02T08:00:00Z" },
  }
  assert.deepEqual(defenderScanReceiptProblems(good, { installerSha256: "a".repeat(64), nowMs }), [])
  assert.deepEqual(defenderScanReceiptProblems(null, { installerSha256: "a".repeat(64), nowMs }), ["defender_scan_receipt_missing_or_unknown"])
  assert.ok(defenderScanReceiptProblems(good, { installerSha256: "b".repeat(64), nowMs }).includes("defender_scan_for_other_bytes"))
  assert.ok(defenderScanReceiptProblems({ ...good, result: "threat" }, { installerSha256: "a".repeat(64), nowMs }).includes("defender_scan_not_clean:threat"))
  assert.ok(defenderScanReceiptProblems({ ...good, scannedAt: "2026-10-30T19:30:00Z", tool: { signatureLastUpdated: "2026-10-30T08:00:00Z" } }, { installerSha256: "a".repeat(64), nowMs }).includes("defender_scan_stale"))
  assert.ok(defenderScanReceiptProblems({ ...good, tool: { signatureLastUpdated: "2026-10-25T08:00:00Z" } }, { installerSha256: "a".repeat(64), nowMs }).includes("defender_signatures_stale_or_unknown"))
  assert.ok(defenderScanReceiptProblems({ ...good, tool: { signatureLastUpdated: null } }, { installerSha256: "a".repeat(64), nowMs }).includes("defender_signatures_stale_or_unknown"))
})

test("the build scans every release-bindable installer and the publish refuses without a clean receipt", () => {
  const build = read("scripts/build-codevalanche-desktop-tauri-windows.mjs")
  // The scan also says whether to refresh Defender's signatures first: always for a publish.
  assert.match(build, /scanInstallerWithDefender\(\{\s*installer: installerPath,\s*updateSignatures: publish \|\| [^\n]*\n\s*\}\)/u)
  const publish = read("scripts/publish-codevalanche-desktop-public-release.mjs")
  assert.match(publish, /defenderScanReceiptProblems\(defenderReceipt, \{ installerSha256 \}\)/u)
  assert.match(publish, /block\(`\[publish\] Windows Defender scan required/u)
})
