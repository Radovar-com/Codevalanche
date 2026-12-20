import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"

import { OUTCOMES } from "./levels.mjs"

export const KNOWN_RED_BASELINE_SCHEMA = "codevalanche.super-regression.baseline@2"

export function classifyApprovalObservation({ approvalVisible, runStarted, running }) {
  if (approvalVisible) return "approved"
  if (!runStarted || running) return "wait"
  return "settled_without_approval"
}

export function classifyNormalCompletion({ expectedText, assistantText, terminalVerdict }) {
  const observed = String(assistantText ?? "").trim()
  const evidence = {
    classification: observed.length === 0 ? "empty" : "nonempty",
    length: observed.length,
    sha256: createHash("sha256").update(observed).digest("hex"),
  }
  if (terminalVerdict !== "success") {
    return { ok: false, reason: "terminal_verdict_not_success", evidence }
  }
  if (observed !== expectedText) {
    return { ok: false, reason: "assistant_text_mismatch", evidence }
  }
  return { ok: true }
}

export function selectCompetingModelCacheKeys(keys, workspaceId) {
  const encoded = encodeURIComponent(workspaceId)
  const exact = new Set([
    `codevalanche-studio:workspace-model:${workspaceId}`,
    `codevalanche-studio:model-preference-authority:${workspaceId}`,
  ])
  return keys.filter((key) => exact.has(key)
    || (key.startsWith("codevalanche-studio:composer-draft:v2:") && key.includes(`:${encoded}:`))
    || key.startsWith(`codevalanche-studio:composer-draft:${workspaceId}:`)
    || key.startsWith(`codevalanche-studio:queued-prompts:${workspaceId}:`))
}

export async function validateKnownRedBaseline({ baseline, currentHead, currentSurface, isAncestor }) {
  const issues = []
  if (!baseline || typeof baseline !== "object") {
    return { ok: false, issues: ["baseline_missing"] }
  }
  if (baseline.schema !== KNOWN_RED_BASELINE_SCHEMA) issues.push("baseline_schema_invalid")
  const recordedSurface = baseline.reviewedSurface
  const validSurface = recordedSurface && typeof recordedSurface === "object"
    && recordedSurface.schema === "codevalanche.super-regression.reviewed-surface@1"
    && Number.isInteger(recordedSurface.fileCount) && recordedSurface.fileCount >= 1
    && /^[a-f0-9]{64}$/u.test(recordedSurface.pathsSha256 ?? "")
    && /^[a-f0-9]{64}$/u.test(recordedSurface.sha256 ?? "")
  if (!validSurface) issues.push("baseline_reviewed_surface_invalid")
  const liveSurfaceValid = currentSurface && typeof currentSurface === "object"
    && currentSurface.schema === "codevalanche.super-regression.reviewed-surface@1"
    && Number.isInteger(currentSurface.fileCount) && currentSurface.fileCount >= 1
    && /^[a-f0-9]{64}$/u.test(currentSurface.pathsSha256 ?? "")
    && /^[a-f0-9]{64}$/u.test(currentSurface.sha256 ?? "")
  if (!liveSurfaceValid) issues.push("current_reviewed_surface_invalid")
  if (validSurface && liveSurfaceValid && (
    recordedSurface.fileCount !== currentSurface.fileCount
    || recordedSurface.pathsSha256 !== currentSurface.pathsSha256
    || recordedSurface.sha256 !== currentSurface.sha256
  )) issues.push("baseline_reviewed_surface_mismatch")
  if (!Array.isArray(baseline.knownRed)) {
    issues.push("baseline_known_red_invalid")
  } else {
    const files = new Set()
    baseline.knownRed.forEach((entry, index) => {
      const file = typeof entry?.file === "string" ? entry.file : ""
      const valid = file.length > 0
        && !file.startsWith("/")
        && !file.split("/").includes("..")
        && Number.isInteger(entry?.failCount)
        && entry.failCount >= 1
        && Number.isInteger(entry?.testCount)
        && entry.testCount >= 1
        && Array.isArray(entry?.failedTests)
        && entry.failedTests.every((name) => typeof name === "string" && name.length > 0)
        && !files.has(file)
      if (!valid) issues.push(`baseline_known_red_entry_invalid:${index}`)
      files.add(file)
    })
  }
  const gitHead = typeof baseline.gitHead === "string" ? baseline.gitHead : ""
  if (!/^[a-f0-9]{40}$/u.test(gitHead)) {
    issues.push("baseline_git_head_invalid")
  } else {
    let ancestor = false
    try { ancestor = await isAncestor(gitHead, currentHead) } catch { ancestor = false }
    if (!ancestor) issues.push("baseline_not_ancestor")
  }
  return { ok: issues.length === 0, issues }
}

export function gitCommitIsAncestor(repoRoot, ancestor, descendant) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
      cwd: repoRoot,
      stdio: "ignore",
    })
    return true
  } catch {
    return false
  }
}

export function baselineUpdateAllowed(record) {
  const reasons = []
  if (record.runComplete !== true) reasons.push("run_not_complete")
  const requested = record.requestedLevels ?? []
  if (requested.length === 0) reasons.push("nothing_requested")
  for (const levelId of requested) {
    const level = (record.levels ?? []).find((candidate) => candidate.id === levelId)
    if (!level) {
      reasons.push(`level_missing:${levelId}`)
      continue
    }
    if (level.outcome !== OUTCOMES.pass && level.outcome !== OUTCOMES.regression) {
      reasons.push(`level_inconclusive:${levelId}`)
    }
    if (!Number.isInteger(level.summary?.files) || level.summary.files < 1) {
      reasons.push(`level_executed_nothing:${levelId}`)
    }
  }
  if ((record.vacuousFiles ?? 0) > 0) reasons.push("vacuous_test_files")
  if ((record.timeouts ?? []).length > 0) reasons.push("timed_out_files")
  if ((record.notExecuted ?? []).length > 0) reasons.push("classified_files_not_executed")
  if (record.supersetInvariant?.ok !== true) reasons.push("superset_invariant_failed")
  if (record.workingTreeClean !== true) reasons.push("working_tree_dirty")
  if (record.restorationClean !== true) reasons.push("restoration_not_clean")
  return { ok: reasons.length === 0, reasons }
}

export function gitWorkingTreeIsClean(repoRoot) {
  try {
    return execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim().length === 0
  } catch {
    return false
  }
}

export function mutationRunExitCode(results) {
  if (!Array.isArray(results) || results.length === 0) return 1
  return results.every((result) => result.outcome === "caught"
    && result.restoredGreen === true
    && result.treeClean !== false
    && result.sourceRestored !== false) ? 0 : 1
}

export function partitionRunFailures(failures, baselineByFile) {
  const timeouts = failures.filter((failure) => failure.timedOut)
  const newFailures = failures.filter((failure) => {
    if (failure.timedOut) return false
    const known = baselineByFile.get(failure.file)
    if (!known) return true
    if (!Number.isInteger(known.failCount) || !Number.isInteger(known.testCount)) return true
    if (failure.failCount > known.failCount || failure.testCount < known.testCount) return true
    if (Array.isArray(known.failedTests) && known.failedTests.length > 0) {
      return failure.failedTests.some((name) => !known.failedTests.includes(name))
    }
    return false
  })
  const knownFailures = failures.filter((failure) =>
    !failure.timedOut && !newFailures.includes(failure))
  return { timeouts, newFailures, knownFailures }
}

export function parityRunExitCode(phases) {
  const entries = Object.entries(phases ?? {})
  if (entries.length < 2) return 1
  return entries.every(([, phase]) => phase?.outcome === OUTCOMES.pass
    && Array.isArray(phase.records)
    && phase.records.length > 0) ? 0 : 1
}
