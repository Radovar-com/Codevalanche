// An installer is made only from an app whose everyday functions were just tried in the built app itself:
// teste/zilnic/proba.mjs starts it with fake models and writes a receipt bound to the app's commit.
// There is no override. A build that must skip it is a rehearsal or a dirty local build, and neither can be published.
// The one exception is KNOWN_DEFECTS below, for an internal installer only: publishing never accepts it.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const COMMIT = /^[0-9a-f]{40}$/u
/** The app of the version people update from, unpacked or installed. The probe updates over it. */
const PREVIOUS_APP_ENV = "CODEVALANCHE_DESKTOP_PREVIOUS_APP"
const PROBE = "teste/zilnic/proba.mjs"

/**
 * An old defect, recognised by the probe on screen, that may not hold back one internal version while its repair
 * is under way. It names the version, the point and what was seen; any other red still stops that installer, and
 * the next version is stopped by this one too.
 */
export const KNOWN_DEFECTS = []

/** Kept beside the installer, so the publish step finds the ones of every platform. */
export const dailyProbeReceiptFileName = (platform) => `codevalanche-daily-probe-${platform}.json`

/** Why this receipt does not vouch for this commit, or null. `points` are the ids the probe has today on that platform. */
export function dailyProbeReceiptProblem({ receipt, commit, platform, points, executableSha256 = null, knownDefects = [] }) {
  if (!COMMIT.test(String(commit))) return "daily_probe_commit_invalid"
  if (!receipt || receipt.schema !== "codevalanche.proba-zilnica@1") return "daily_probe_receipt_invalid"
  if (receipt.platforma !== platform) return `daily_probe_other_platform: ${receipt.platforma}`
  if (receipt.commit !== commit) return `daily_probe_other_commit: ${receipt.commit}`
  if (receipt.puncteDin !== commit || receipt.arboreCurat !== true) return "daily_probe_points_not_from_this_commit"
  if (executableSha256 && receipt.aplicatie?.sha256 !== executableSha256) return "daily_probe_other_executable"
  const rows = Array.isArray(receipt.puncte) ? receipt.puncte : []
  const known = (row) => knownDefects.some((one) => one.version === receipt.aplicatie?.versiune && one.point === row.id && one.defect === row.defect)
  const failed = rows.filter((row) => row.ok !== true)
  const unaccepted = failed.filter((row) => !known(row))
  // Stops the installer like any red. It only says that the point got no answer: a computer too busy, or nothing measured.
  if (unaccepted.length && unaccepted.every((row) => row.neverificat === true)) return `daily_probe_not_verified: ${unaccepted.map((row) => row.id).join(", ")}; the probe could not judge it, run it again`
  const red = unaccepted.map((row) => row.id)
  if (receipt.ok !== (failed.length === 0) || red.length) return `daily_probe_red: ${red.join(", ")}`
  const missing = points.filter((id) => !rows.some((row) => row.id === id))
  return points.length === 0 || missing.length ? `daily_probe_points_missing: ${missing.join(", ")}` : null
}

const readReceipt = (file) => {
  try { return JSON.parse(readFileSync(file, "utf8")) } catch { return null }
}
async function pointsOf(repoRoot, platform) {
  const { puncteDeProbat } = await import(pathToFileURL(path.join(repoRoot, "teste/zilnic/puncte.mjs")).href)
  return puncteDeProbat(platform).map((point) => point.id)
}

/** Asked before the long build, so it does not fail at its end for a missing path. */
export function requirePreviousApp(env) {
  const previousApp = env[PREVIOUS_APP_ENV]?.trim()
  if (!previousApp || !existsSync(previousApp)) {
    throw new Error(`daily_probe_previous_app_missing: set ${PREVIOUS_APP_ENV} to the main executable of the last published version, unpacked or installed; the probe updates over it`)
  }
  return path.resolve(previousApp)
}

/** Tries the unpacked app, before it is packaged. Throws unless every point is green or a known defect of exactly this version. */
export async function runDailyProbe({ repoRoot, executable, previousApp, commit, receiptPath, env }) {
  // An earlier receipt must not speak for a probe that died before writing its own.
  rmSync(receiptPath, { force: true })
  const result = spawnSync(process.execPath, [path.join(repoRoot, PROBE), "--exe", executable, "--precedenta", previousApp, "--chitanta", receiptPath], { cwd: repoRoot, env, stdio: "inherit", windowsHide: true })
  const receipt = readReceipt(receiptPath)
  const problem = dailyProbeReceiptProblem({
    receipt, commit, knownDefects: KNOWN_DEFECTS, platform: process.platform, points: await pointsOf(repoRoot, process.platform),
    executableSha256: createHash("sha256").update(readFileSync(executable)).digest("hex"),
  })
  if (problem || result.status !== (receipt.ok ? 0 : 1)) throw new Error(`${problem ?? `daily_probe_failed: exit ${result.status}`}; try it again with: node ${PROBE} --exe "${executable}" --precedenta "${previousApp}"`)
  for (const row of receipt.puncte.filter((one) => one.ok !== true)) console.warn(`[daily probe] known defect in ${receipt.aplicatie.versiune}, still open: ${row.nume}: ${row.spus}`)
}

/** The publish step wants every platform, because a point that needs one platform is tried only there. */
export async function dailyProbePublicationProblems({ repoRoot, commit, folders }) {
  const problems = []
  for (const platform of ["win32", "linux"]) {
    const name = dailyProbeReceiptFileName(platform)
    const file = folders.map((folder) => path.join(folder, name)).find((candidate) => existsSync(candidate))
    const problem = file
      ? dailyProbeReceiptProblem({ receipt: readReceipt(file), commit, platform, points: await pointsOf(repoRoot, platform) })
      : `daily_probe_receipt_missing: ${name}`
    if (problem) problems.push(problem)
  }
  return problems
}
