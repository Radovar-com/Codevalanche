// Windows Defender scan of a finished installer, before anyone downloads it.
//
// Why (Maintainer, 2 Nov 2026): the installer is not code-signed. If Microsoft
// Defender ever flags it — a false positive is enough — people delete it and
// do not come back. So every installer is scanned on the build PC with the
// Defender that ships with Windows (free, nothing leaves the machine), and the
// public publish refuses an installer without a clean, fresh scan of exactly
// those bytes.
//
//   node scripts/release/defender-installer-scan.mjs --installer <setup.exe> [--receipt <path>] [--no-signature-update]
//
// Exit 0 = clean; 1 = Defender reported a threat; 2 = the scan could not run or
// was inconclusive (Defender missing or disabled, MpCmdRun failed, the
// installer is missing, an unknown exit code). Only a clean result writes
// `result: "clean"`; nothing is ever assumed clean.
//
// MpCmdRun answers 2 both for "threat found" and for most of its own failures
// (seen on the build PC, 2 Nov 2026: a relative path gives "CmdTool: Failed
// with hr = 0x80508023" and exit 2). So the exit code alone never means a
// threat: a threat needs Defender's own threat report in the output, and clean
// needs exit 0 plus Defender's "found no threats". The installer path is made
// absolute before the scan, because MpCmdRun does not resolve relative paths.
//
// The scan uses `-DisableRemediation`: Defender reports, but does not move or
// delete the installer, so a false positive can still be reported to Microsoft
// with the exact file.

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const DEFENDER_SCAN_RECEIPT_SCHEMA = "codevalanche.desktop.defender-installer-scan.v1"
export const DEFENDER_SCAN_RECEIPT_FILE_NAME = "codevalanche-desktop-defender-scan-receipt.json"
/** A publish refuses a scan older than this, or one made with signatures older than this. */
export const DEFENDER_SCAN_MAX_AGE_MS = 24 * 60 * 60 * 1000
export const DEFENDER_SIGNATURE_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000

const THREAT_REPORT = [/found\s+[1-9]\d*\s+threats?/iu, /LIST OF DETECTED THREATS/iu, /^\s*Threat\s*:/imu]
const MPCMDRUN_FAILURE = /Failed with hr\s*=?\s*(0x[0-9a-f]{1,8})/iu
const NO_THREATS = /found\s+no\s+threats/iu

/**
 * What one MpCmdRun `-Scan` said. A threat only when Defender reports one in its
 * output; clean only on exit 0 with "found no threats"; everything else
 * (including exit 2 with "Failed with hr", which MpCmdRun uses for its own
 * errors) is an error with a reason, never a threat and never clean.
 */
export function classifyDefenderScan(exitCode, output = "") {
  const text = typeof output === "string" ? output : ""
  if (THREAT_REPORT.some((pattern) => pattern.test(text))) return { result: "threat" }
  const failure = MPCMDRUN_FAILURE.exec(text)
  if (failure) return { result: "error", reason: `mpcmdrun_failed_hr_${failure[1].toLowerCase()}` }
  if (exitCode === 0 && NO_THREATS.test(text)) return { result: "clean" }
  if (exitCode === 0) return { result: "error", reason: "no_clean_confirmation" }
  if (exitCode === 2) return { result: "error", reason: "exit_2_without_threat_report" }
  return { result: "error", reason: "unknown_exit_code" }
}

function compareVersionNames(a, b) {
  const left = a.split(/[.-]/u).map((part) => Number.parseInt(part, 10) || 0)
  const right = b.split(/[.-]/u).map((part) => Number.parseInt(part, 10) || 0)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0)
    if (delta !== 0) return delta
  }
  return 0
}

/**
 * The newest Defender platform's MpCmdRun.exe, else the in-box copy.
 * The platform folder is what Windows Update keeps current; Program Files can lag.
 */
export function locateMpCmdRun(env = process.env, fs = { existsSync, readdirSync }) {
  const programData = env.ProgramData || env.PROGRAMDATA || "C:\\ProgramData"
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files"
  const platformRoot = path.win32.join(programData, "Microsoft", "Windows Defender", "Platform")
  const candidates = []
  try {
    const versions = fs.readdirSync(platformRoot).filter((name) => /^\d/u.test(name)).sort(compareVersionNames).reverse()
    for (const version of versions) candidates.push(path.win32.join(platformRoot, version, "MpCmdRun.exe"))
  } catch {
    // No platform folder: fall through to the in-box copy.
  }
  candidates.push(path.win32.join(programFiles, "Windows Defender", "MpCmdRun.exe"))
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null
}

function runCapture(file, args, timeoutMs) {
  try {
    const stdout = execFileSync(file, args, { encoding: "utf8", windowsHide: true, timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] })
    return { exitCode: 0, output: stdout }
  } catch (error) {
    const output = `${error?.stdout ?? ""}${error?.stderr ?? ""}`
    return { exitCode: typeof error?.status === "number" ? error.status : null, output }
  }
}

/** Engine and signature versions, read without elevation. Null fields when Windows does not answer. */
function readDefenderStatus(run) {
  const script = "Get-MpComputerStatus | Select-Object AMEngineVersion,AntivirusSignatureVersion,AntivirusSignatureLastUpdated,AntivirusEnabled | ConvertTo-Json -Compress"
  const { exitCode, output } = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 60_000)
  if (exitCode !== 0) return { engineVersion: null, signatureVersion: null, signatureLastUpdated: null, antivirusEnabled: null }
  try {
    const status = JSON.parse(output.trim())
    const updated = status.AntivirusSignatureLastUpdated
    // PowerShell 5 serializes DateTime as "/Date(1730563200000)/".
    const epoch = typeof updated === "string" ? /\/Date\((\d+)\)\//u.exec(updated)?.[1] : null
    const signatureLastUpdated = epoch ? new Date(Number(epoch)).toISOString()
      : typeof updated === "string" && !Number.isNaN(Date.parse(updated)) ? new Date(updated).toISOString()
      : null
    return {
      engineVersion: typeof status.AMEngineVersion === "string" ? status.AMEngineVersion : null,
      signatureVersion: typeof status.AntivirusSignatureVersion === "string" ? status.AntivirusSignatureVersion : null,
      signatureLastUpdated,
      antivirusEnabled: typeof status.AntivirusEnabled === "boolean" ? status.AntivirusEnabled : null,
    }
  } catch {
    return { engineVersion: null, signatureVersion: null, signatureLastUpdated: null, antivirusEnabled: null }
  }
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}

/**
 * Scans one installer and returns the receipt (it does not write it).
 * `run` and `platform` are injectable so the decision logic is testable off Windows.
 */
export function scanInstallerWithDefender({
  installer,
  updateSignatures = true,
  platform = process.platform,
  env = process.env,
  run = runCapture,
  locate = locateMpCmdRun,
  now = () => new Date(),
} = {}) {
  if (!installer) throw new Error("[defender-scan] installer missing: no path given")
  // MpCmdRun does not resolve a relative path ("Failed with hr = 0x80508023").
  installer = path.resolve(installer)
  if (!existsSync(installer)) throw new Error(`[defender-scan] installer missing: ${installer}`)
  const base = {
    schema: DEFENDER_SCAN_RECEIPT_SCHEMA,
    installer: { fileName: path.basename(installer), sizeBytes: statSync(installer).size, sha256: sha256File(installer) },
    scannedAt: now().toISOString(),
  }
  if (platform !== "win32") {
    return { ...base, result: "unavailable", reason: "not_windows", tool: null, signatureUpdate: "skipped", exitCode: null }
  }
  const mpCmdRun = locate(env)
  if (!mpCmdRun) {
    return { ...base, result: "unavailable", reason: "mpcmdrun_missing", tool: null, signatureUpdate: "skipped", exitCode: null }
  }
  let signatureUpdate = "skipped"
  if (updateSignatures) {
    // Best effort: a failed update is recorded, and the age check at publish decides.
    signatureUpdate = run(mpCmdRun, ["-SignatureUpdate"], 10 * 60_000).exitCode === 0 ? "updated" : "failed"
  }
  const status = readDefenderStatus(run)
  const scan = run(mpCmdRun, ["-Scan", "-ScanType", "3", "-File", installer, "-DisableRemediation"], 20 * 60_000)
  const verdict = classifyDefenderScan(scan.exitCode, scan.output)
  // The file must still be the one we hashed: a scan of other bytes proves nothing.
  const after = existsSync(installer) ? sha256File(installer) : null
  if (after !== base.installer.sha256) {
    return { ...base, result: "error", reason: "installer_changed_during_scan", tool: { path: mpCmdRun, ...status }, signatureUpdate, exitCode: scan.exitCode }
  }
  return {
    ...base,
    result: verdict.result,
    ...(verdict.result === "error" ? { reason: status.antivirusEnabled === false ? "defender_disabled" : verdict.reason } : {}),
    tool: { path: mpCmdRun, ...status },
    signatureUpdate,
    exitCode: scan.exitCode,
    // The last lines only: MpCmdRun prints the threat name or its error there, never file contents.
    outputTail: scan.output.split(/\r?\n/u).filter((line) => line.trim()).slice(-8),
  }
}

/**
 * What the public publish checks. Returns the list of reasons to refuse
 * (empty = acceptable): a clean result, for exactly these bytes, recent, with
 * recent signatures.
 */
export function defenderScanReceiptProblems(receipt, { installerSha256, nowMs = Date.now() } = {}) {
  const problems = []
  if (!receipt || receipt.schema !== DEFENDER_SCAN_RECEIPT_SCHEMA) return ["defender_scan_receipt_missing_or_unknown"]
  if (receipt.result !== "clean") problems.push(`defender_scan_not_clean:${receipt.result}${receipt.reason ? `:${receipt.reason}` : ""}`)
  if (!installerSha256 || receipt.installer?.sha256 !== installerSha256) problems.push("defender_scan_for_other_bytes")
  const scannedAt = Date.parse(receipt.scannedAt)
  if (Number.isNaN(scannedAt) || nowMs - scannedAt > DEFENDER_SCAN_MAX_AGE_MS || scannedAt - nowMs > 5 * 60_000) problems.push("defender_scan_stale")
  const signatures = Date.parse(receipt.tool?.signatureLastUpdated ?? "")
  if (Number.isNaN(signatures) || scannedAt - signatures > DEFENDER_SIGNATURE_MAX_AGE_MS) problems.push("defender_signatures_stale_or_unknown")
  return problems
}

function parseArgs(argv) {
  const options = { installer: null, receipt: null, updateSignatures: true }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--installer") options.installer = argv[++index]
    else if (arg === "--receipt") options.receipt = argv[++index]
    else if (arg === "--no-signature-update") options.updateSignatures = false
    else throw new Error(`[defender-scan] unknown argument: ${arg}`)
  }
  if (!options.installer) throw new Error("[defender-scan] --installer <setup.exe> is required")
  options.installer = path.resolve(options.installer)
  options.receipt = options.receipt ? path.resolve(options.receipt) : path.join(path.dirname(options.installer), DEFENDER_SCAN_RECEIPT_FILE_NAME)
  return options
}

function runCli(argv) {
  let options
  let receipt
  try {
    options = parseArgs(argv)
    receipt = scanInstallerWithDefender({ installer: options.installer, updateSignatures: options.updateSignatures })
    writeFileSync(options.receipt, `${JSON.stringify(receipt, null, 2)}\n`)
  } catch (error) {
    // A missing installer, a bad argument or an unwritable receipt is "could not scan" (2), never "threat" (1).
    console.error(`[defender-scan] INCONCLUSIVE: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  const label = { clean: "CLEAN", threat: "THREAT FOUND", error: "INCONCLUSIVE", unavailable: "NOT RUN" }[receipt.result]
  console.log(`[defender-scan] ${label}: ${receipt.installer.fileName} (sha256 ${receipt.installer.sha256.slice(0, 16)}…)`)
  if (receipt.tool) console.log(`[defender-scan] engine ${receipt.tool.engineVersion ?? "?"}, signatures ${receipt.tool.signatureVersion ?? "?"} (${receipt.tool.signatureLastUpdated ?? "unknown date"}), update ${receipt.signatureUpdate}`)
  if (receipt.reason) console.log(`[defender-scan] reason: ${receipt.reason}`)
  if (receipt.result !== "clean") for (const line of receipt.outputTail ?? []) console.log(`[defender-scan]   ${line}`)
  console.log(`[defender-scan] receipt: ${options.receipt}`)
  return receipt.result === "clean" ? 0 : receipt.result === "threat" ? 1 : 2
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2))
}
