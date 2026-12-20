/** Input freshness for the existing poisoned-ambient sweep, never an isolation verdict. */
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { buildReviewedSurfaceIdentity } from "../../scripts/super-regression/lib/reviewed-surface.mjs"
import { readWindowsEnvValue } from "../../scripts/codevalanche-desktop-build-env.mjs"
import { CODEVALANCHE_SIDECAR_LAUNCH_ENVIRONMENT_NAMES } from "../../lib/desktop/codevalancheDesktopSidecarLaunchEnvironment.ts"

const schema = "codevalanche.sandbox-sweep-inputs@1"
const manifestPath = "tests/_helpers/codevalanche-test-isolation-sweep.json"
// Consume the launch owner's path-valued names, including packaged resources.
// These values are only checked for presence; no external path is opened.
const launchPathInputs = CODEVALANCHE_SIDECAR_LAUNCH_ENVIRONMENT_NAMES.filter((name) => /_(?:PATH|ROOT|DIR|EXECUTABLE|EXE|SERVER|MANIFEST)$/u.test(name))
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex")

function treeInputs(root, relative, binariesOnly, records) {
  const absolute = path.join(root, relative)
  let stat
  try { stat = lstatSync(absolute) } catch (error) {
    if (error.code !== "ENOENT") throw error
    records.push({ path: relative, sha256: null })
    return
  }
  // A reparse target outside the captured tree is an incomplete graph. Do not
  // follow it into another checkout or a user's profile; force reobservation.
  if (stat.isSymbolicLink()) throw new Error("sandbox input graph contains a symbolic link")
  if (stat.isDirectory()) {
    if (relative !== "." && existsSync(path.join(absolute, ".git"))) throw new Error("nested input checkout is outside the captured authority")
    for (const entry of readdirSync(absolute).sort()) {
      if (entry === ".git") continue
      if (/^(?:\.creator|\.claude|_worktrees$|_sol$)/iu.test(entry)) throw new Error("private or unknown input root requires reobservation")
      if (relative === "." && ["node_modules", ".next"].includes(entry)) continue
      treeInputs(root, `${relative}/${entry}`, binariesOnly, records)
    }
  } else if (stat.isFile() && (!binariesOnly || /\.(exe|dll|node)$/iu.test(relative))) {
    records.push({ path: relative, sha256: digest(readFileSync(absolute)) })
  }
}

/**
 * Until a complete per-test effect graph exists, use the existing reviewed
 * source owner as a conservative closure. Unrelated prose remains reusable;
 * a material source change reobserves the wider affected (unknown) scope.
 * Runtime outputs/dependencies are separate because Git omits these bytes.
 * Capture once per sweep/pin, not once per test. Failure means no reusable proof.
 */
export function captureSandboxSweepInputs({ root, platform = { name: process.platform, arch: process.arch, release: os.release(), node: process.version }, nodeExecutable = process.execPath, env = process.env, resourcesPath = Reflect.get(process, "resourcesPath") } = {}) {
  try {
    if (resourcesPath || launchPathInputs.some((name) => Boolean(readWindowsEnvValue(env, name)))) return null
    // Non-shell operator inputs retain the conservative positive detection.
    const nativeOverride = Object.keys(env).map((key) => key.toUpperCase()).some((key) => /^(?:CODEVALANCHE|CREATOR|SEC1_)/u.test(key)
      && !key.startsWith("CODEVALANCHE_TEST_") && /(?:HOST|KERNEL|ENGINE|CARGO|NATIVE|EXECUTABLE|BINARY|EXE)/u.test(key)
      && /(?:PATH|ROOT|DIR|CARGO|FIXTURE|EXE|BINARY|EXECUTABLE)$/u.test(key) && Boolean(readWindowsEnvValue(env, key)))
    if (nativeOverride) return null // Unobserved configured authority; never open its path.
    const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8", windowsHide: true }).split("\0").filter(Boolean)
    const source = buildReviewedSurfaceIdentity({ rootDir: root, classifiedTestFiles: untracked, excludedPaths: [manifestPath], includeAllSourceRoots: true })
    const runtimeInputs = []
    treeInputs(root, ".", true, runtimeInputs)
    treeInputs(root, "node_modules", false, runtimeInputs)
    treeInputs(root, ".next", false, runtimeInputs)
    return {
      schema, closure: "conservative-reviewed-source-and-runtime",
      source, platform, nodeExecutableSha256: digest(readFileSync(nodeExecutable)),
      runtimeInputsSha256: digest(JSON.stringify(runtimeInputs)),
      runtimeInputCount: runtimeInputs.length,
    }
  } catch {
    return null
  }
}

export function sandboxSweepInputsMatch(recorded, current) {
  return recorded?.schema === schema && current?.schema === schema && isDeepStrictEqual(recorded, current)
}

export function canReuseSandboxSweepEntry(recorded, currentHash, currentInputs) {
  return recorded?.hash === currentHash && sandboxSweepInputsMatch(recorded.inputs, currentInputs)
}
