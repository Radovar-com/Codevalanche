import crypto from "node:crypto"
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { assertCodevalancheDesktopCleanGitBinding } from "./codevalanche-desktop-git-binding.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const INSTALLER_BASENAME = /^Codevalanche-Desktop-Setup-.+\.exe$/u
const DEFAULT_MAX_ENTRIES = 100_000

export function verifyCodevalancheDesktopNsisArtifact(input = {}) {
  const outputRoot = path.resolve(String(input.outputRoot || ""))
  const expectedName = String(input.expectedName || "")
  const expectedHead = String(input.expectedHead || "").trim()
  const maxEntries = input.maxEntries ?? DEFAULT_MAX_ENTRIES
  const deps = {
    readFileSync,
    readdirSync,
    lstatSync,
    realpathSync,
    openSync,
    fstatSync,
    closeSync,
    assertCleanGitBinding: assertCodevalancheDesktopCleanGitBinding,
    ...input.deps,
  }
  const errors = []
  const gitHeadResult = input.gitHeadResult ?? (Object.hasOwn(input, "gitHead")
    ? successfulGitResult(input.gitHead)
    : runGitText(["rev-parse", "HEAD"], input.repoRoot || repoRoot))
  const gitStatusResult = input.gitStatusResult ?? (Object.hasOwn(input, "gitStatus")
    ? successfulGitResult(input.gitStatus)
    : readContentAwareGitStatus(input.repoRoot || repoRoot, input.allowDirtyLocalBuild, deps))
  const gitHead = String(gitHeadResult?.stdout || "").trim()
  const gitStatus = String(gitStatusResult?.stdout || "")

  if (!path.isAbsolute(outputRoot) || outputRoot === path.parse(outputRoot).root) errors.push("nsis_output_root_invalid")
  if (!INSTALLER_BASENAME.test(expectedName) || path.basename(expectedName) !== expectedName) {
    errors.push("nsis_expected_name_invalid")
  }
  if (!/^[a-f0-9]{40}$/u.test(expectedHead)) errors.push("nsis_expected_head_invalid")
  if (gitHeadResult?.ok !== true) errors.push("nsis_git_head_command_failed")
  else if (!/^[a-f0-9]{40}$/u.test(gitHead)) errors.push("nsis_git_head_invalid")
  else if (gitHead !== expectedHead) errors.push("nsis_git_head_mismatch")
  if (gitStatusResult?.ok !== true) errors.push("nsis_git_status_command_failed")
  else if (gitStatus.trim() && input.allowDirtyLocalBuild !== true) {
    errors.push("nsis_worktree_dirty")
  }
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) errors.push("nsis_scan_max_entries_invalid")

  const scan = errors.includes("nsis_output_root_invalid") || errors.includes("nsis_scan_max_entries_invalid")
    ? { candidates: [], rootRealPath: null }
    : findInstallerCandidates(outputRoot, maxEntries, errors, deps)
  const candidates = scan.candidates
  if (candidates.length !== 1) errors.push(`nsis_installer_candidate_count_invalid:${candidates.length}`)

  const expectedPath = path.join(outputRoot, expectedName)
  const installerPath = candidates.length === 1 ? candidates[0] : null
  if (installerPath && normalizePath(installerPath) !== normalizePath(expectedPath)) {
    errors.push("nsis_installer_path_mismatch")
  }

  let installerSha256 = null
  let installerSize = null
  if (installerPath && errors.length === 0) {
    let installerHandle
    try {
      installerHandle = openContainedRegularFile(installerPath, scan.rootRealPath, deps)
      const installerBytes = deps.readFileSync(installerHandle)
      installerSize = installerBytes.length
      installerSha256 = crypto.createHash("sha256").update(installerBytes).digest("hex")
    } catch (error) {
      errors.push(error instanceof ContainmentError ? error.code : "nsis_installer_hash_failed")
    } finally {
      if (installerHandle !== undefined) {
        try {
          deps.closeSync(installerHandle)
        } catch {
          errors.push("nsis_installer_handle_close_failed")
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    expectedHead,
    gitHead: gitHeadResult?.ok === true && /^[a-f0-9]{40}$/u.test(gitHead) ? gitHead : null,
    installerPath,
    installerSize,
    installerSha256,
    candidateCount: candidates.length,
    maxEntries,
  }
}

export function writeCodevalancheDesktopNsisArtifactReceipt(report, receiptPath, deps = {}) {
  if (report?.ok !== true) throw new Error("nsis_receipt_report_not_verified")
  if (
    typeof report.expectedHead !== "string"
    || !/^[a-f0-9]{40}$/u.test(report.expectedHead)
    || typeof report.installerPath !== "string"
    || !path.isAbsolute(report.installerPath)
    || !Number.isSafeInteger(report.installerSize)
    || report.installerSize < 0
    || typeof report.installerSha256 !== "string"
    || !/^[a-f0-9]{64}$/u.test(report.installerSha256)
  ) {
    throw new Error("nsis_receipt_report_invalid")
  }
  const resolvedReceiptPath = path.resolve(String(receiptPath || ""))
  if (resolvedReceiptPath === path.parse(resolvedReceiptPath).root) {
    throw new Error("nsis_receipt_path_invalid")
  }
  if (normalizePath(resolvedReceiptPath) === normalizePath(report.installerPath)) {
    throw new Error("nsis_receipt_path_conflict")
  }
  if (
    normalizePath(path.dirname(resolvedReceiptPath))
    !== normalizePath(path.dirname(report.installerPath))
  ) {
    throw new Error("nsis_receipt_path_outside_output")
  }
  const receipt = {
    schema: "codevalanche.desktop.nsis-artifact-receipt@1",
    expectedHead: report.expectedHead,
    installer: {
      path: report.installerPath,
      size: report.installerSize,
      sha256: report.installerSha256,
    },
  }
  ;(deps.writeFileSync || writeFileSync)(
    resolvedReceiptPath,
    `${JSON.stringify(receipt, null, 2)}\n`,
    "utf8",
  )
  return receipt
}

function findInstallerCandidates(root, maxEntries, errors, deps) {
  const candidates = []
  let rootRealPath
  try {
    const rootStat = deps.lstatSync(root)
    if (isLink(rootStat)) {
      errors.push("nsis_scan_link_or_reparse_forbidden")
      return { candidates, rootRealPath: null }
    }
    rootRealPath = deps.realpathSync(root)
  } catch {
    errors.push("nsis_scan_root_resolution_failed")
    return { candidates, rootRealPath: null }
  }
  const stack = [root]
  const visitedDirectories = new Set()
  let entriesScanned = 0
  while (stack.length > 0) {
    const current = stack.pop()
    let stat
    let realPath
    try {
      stat = deps.lstatSync(current)
    } catch {
      errors.push("nsis_scan_stat_failed")
      return { candidates, rootRealPath }
    }
    if (isLink(stat)) {
      errors.push("nsis_scan_link_or_reparse_forbidden")
      continue
    }
    try {
      realPath = deps.realpathSync(current)
    } catch {
      errors.push("nsis_scan_realpath_failed")
      continue
    }
    if (!isPathContained(rootRealPath, realPath)) {
      errors.push("nsis_scan_path_escape")
      continue
    }
    entriesScanned += 1
    if (entriesScanned > maxEntries) {
      errors.push("nsis_scan_entry_limit_exceeded")
      return { candidates, rootRealPath }
    }
    if (stat.isDirectory()) {
      const directoryKey = normalizePath(realPath)
      if (visitedDirectories.has(directoryKey)) {
        errors.push("nsis_scan_cycle_detected")
        continue
      }
      visitedDirectories.add(directoryKey)
      let entries
      try {
        entries = deps.readdirSync(current)
      } catch {
        errors.push("nsis_scan_readdir_failed")
        return { candidates, rootRealPath }
      }
      for (const entry of entries) stack.push(path.join(current, entry))
      continue
    }
    if (stat.isFile() && INSTALLER_BASENAME.test(path.basename(current))) candidates.push(path.resolve(current))
  }
  return { candidates: candidates.sort(), rootRealPath }
}

function openContainedRegularFile(filePath, rootRealPath, deps) {
  if (!rootRealPath) throw new ContainmentError("nsis_scan_root_resolution_failed")
  const beforeOpen = deps.lstatSync(filePath)
  if (isLink(beforeOpen)) throw new ContainmentError("nsis_scan_link_or_reparse_forbidden")
  if (!beforeOpen.isFile()) throw new ContainmentError("nsis_scan_candidate_not_regular_file")
  const beforeRealPath = deps.realpathSync(filePath)
  if (!isPathContained(rootRealPath, beforeRealPath)) throw new ContainmentError("nsis_scan_path_escape")

  const handle = deps.openSync(filePath, "r")
  try {
    const openedStat = deps.fstatSync(handle, { bigint: true })
    const pathStat = deps.lstatSync(filePath, { bigint: true })
    if (isLink(pathStat)) throw new ContainmentError("nsis_scan_link_or_reparse_forbidden")
    if (!pathStat.isFile()) throw new ContainmentError("nsis_scan_candidate_not_regular_file")
    const currentRealPath = deps.realpathSync(filePath)
    if (!isPathContained(rootRealPath, currentRealPath)) throw new ContainmentError("nsis_scan_path_escape")
    if (!hasSameFileIdentity(openedStat, pathStat)) {
      throw new ContainmentError("nsis_scan_candidate_identity_changed")
    }
    return handle
  } catch (error) {
    try {
      deps.closeSync(handle)
    } catch {
      throw new ContainmentError("nsis_installer_handle_close_failed")
    }
    throw error
  }
}

function hasSameFileIdentity(left, right) {
  return left?.dev !== undefined && left?.ino !== undefined &&
    right?.dev !== undefined && right?.ino !== undefined &&
    left.dev === right.dev && left.ino === right.ino
}

function isLink(stat) {
  return typeof stat?.isSymbolicLink === "function" && stat.isSymbolicLink()
}

function isPathContained(root, candidate) {
  const relativePath = path.relative(path.resolve(root), path.resolve(candidate))
  return relativePath === "" || (!relativePath.startsWith(`..${path.sep}`) && relativePath !== ".." && !path.isAbsolute(relativePath))
}

class ContainmentError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function runGitText(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true })
  return { ok: result.status === 0, status: result.status, stdout: String(result.stdout || "").trim() }
}

function successfulGitResult(stdout) {
  return { ok: true, status: 0, stdout: String(stdout ?? "") }
}

function readContentAwareGitStatus(root, allowDirtyLocalBuild, deps) {
  try {
    deps.assertCleanGitBinding(root, {
      ...process.env,
      CODEVALANCHE_DESKTOP_ALLOW_DIRTY_LOCAL_BUILD: allowDirtyLocalBuild ? "1" : "",
    })
    return successfulGitResult("")
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes("dirty_worktree_forbidden")) return successfulGitResult("dirty")
    return { ok: false, status: 1, stdout: "" }
  }
}

function normalizePath(value) {
  return path.resolve(value).replace(/\\/gu, "/").toLowerCase()
}

function parseArgs(argv) {
  const parsed = {}
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]
    const value = argv[index + 1]
    if (!key?.startsWith("--") || value === undefined || value.startsWith("--")) {
      throw new Error("nsis_verifier_arguments_invalid")
    }
    const name = key.slice(2)
    if (Object.hasOwn(parsed, name)) throw new Error("nsis_verifier_argument_duplicate")
    parsed[name] = value
  }
  return parsed
}

function runCli() {
  const args = parseArgs(process.argv.slice(2))
  const report = verifyCodevalancheDesktopNsisArtifact({
    outputRoot: args["output-root"],
    expectedName: args["expected-name"],
    expectedHead: args["expected-head"],
    allowDirtyLocalBuild: process.env.CODEVALANCHE_DESKTOP_ALLOW_DIRTY_LOCAL_BUILD === "1",
  })
  if (report.ok && args.receipt) {
    writeCodevalancheDesktopNsisArtifactReceipt(report, args.receipt)
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  if (!report.ok) process.exitCode = 1
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    runCli()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
