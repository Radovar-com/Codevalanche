import { existsSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { evaluateFinalReleaseSource } from "./release/final-source-gate.mjs"
import { readWindowsEnvValue } from "./codevalanche-desktop-build-env.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))

export function buildCodevalancheDesktopReleaseGuardReport(input = {}) {
  const root = input.repoRoot || repoRoot
  const packageJson = readPackageJson(root)
  const errors = []

  const scripts = packageJson && typeof packageJson.scripts === "object" ? packageJson.scripts : null
  const devDependencies = packageJson && typeof packageJson.devDependencies === "object" ? packageJson.devDependencies : null
  if (!packageJson) errors.push("package_json_missing_or_invalid")

  const head = git(root, ["rev-parse", "--verify", "HEAD"])
  if (head.status !== 0 || !head.stdout.trim()) errors.push("git_head_unknown")
  const branch = git(root, ["branch", "--show-current"])
  const currentBranch = branch.stdout.trim()
  const requiredBranch = input.requiredBranch || process.env.CODEVALANCHE_DESKTOP_RELEASE_BRANCH || ""
  if (!currentBranch) errors.push("git_branch_unknown")
  if (requiredBranch && currentBranch !== requiredBranch) {
    errors.push(`git_wrong_branch:${currentBranch || "unknown"}!=${requiredBranch}`)
  }
  const status = git(root, ["status", "--porcelain"])
  const dirtyLines = status.stdout.split(/\r?\n/).filter(Boolean)
  if (dirtyLines.length > 0 && input.allowDirty !== true) {
    errors.push(`git_worktree_dirty:${dirtyLines.length}`)
  }
  const finalSource = input.finalSource ? evaluateFinalReleaseSource({ ...input.finalSource, repoRoot: root }) : null
  if (finalSource) errors.push(...finalSource.errors)
  if (finalSource?.source && (finalSource.source.head !== head.stdout.trim() || finalSource.source.branch !== currentBranch || finalSource.source.dirtyEntries !== dirtyLines.length)) errors.push("final_source_guard_capture_drift")

  return {
    ok: errors.length === 0,
    errors,
    branch: currentBranch,
    commit: head.stdout.trim(),
    dirtyPathCount: dirtyLines.length,
    packageScriptCount: scripts ? Object.keys(scripts).length : 0,
    packageDevDependencyCount: devDependencies ? Object.keys(devDependencies).length : 0,
    ...(finalSource ? { finalSource } : {}),
  }
}

function readPackageJson(root) {
  const packagePath = path.join(root, "package.json")
  if (!existsSync(packagePath)) return null
  try {
    return JSON.parse(readFileSync(packagePath, "utf8"))
  } catch {
    return null
  }
}

function git(root, args) {
  return spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  })
}

const invokedAsCli = process.argv[1]
  ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false

if (invokedAsCli) {
  const args = new Set(process.argv.slice(2))
  const option = name => process.argv.slice(2).find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
  const finalSource = args.has("--final-source") ? {
    freezePath: option("freeze") || readWindowsEnvValue(process.env, "CODEVALANCHE_DESKTOP_RELEASE_FREEZE"),
    suiteReceiptPath: option("suite-receipt") || readWindowsEnvValue(process.env, "CODEVALANCHE_DESKTOP_CANONICAL_RECEIPT"),
    testAuditPath: option("test-audit") || readWindowsEnvValue(process.env, "CODEVALANCHE_DESKTOP_TEST_AUDIT"),
  } : null
  const report = buildCodevalancheDesktopReleaseGuardReport({
    allowDirty: args.has("--allow-dirty") || process.env.CODEVALANCHE_DESKTOP_RELEASE_GUARD_ALLOW_DIRTY === "1",
    ...(finalSource ? { finalSource } : {}),
  })
  for (const error of report.errors) {
    console.error(`[release-guard] ${error}`)
  }
  console.log(`[release-guard] branch=${report.branch || "unknown"} commit=${report.commit || "unknown"} dirty=${report.dirtyPathCount} scripts=${report.packageScriptCount} devDeps=${report.packageDevDependencyCount}`)
  if (report.finalSource) console.log(JSON.stringify(report.finalSource))
  if (!report.ok) process.exit(1)
}
