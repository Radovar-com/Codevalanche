import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"
import { formatCodevalancheStudioDateTime, formatCodevalancheStudioNumber } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { formatCodevalancheStudioModelIdAsName } from "./codevalancheStudioResolvedModelSelection.ts"

/**
 * n10 U1b (MANDAT-FINAL U1b.1-U1b.7, K6.11, K6.13): how the app's check of an agent is shown next to
 * its mark. Pure: reads the overview's `check` (D1/D2, the shape agreed with C-D1 and C-D2 on 15 Nov 2026)
 * and gives the words' keys, the time, and the evidence's rows for the detail popover. Never says
 * "correct": a command "exited with 0", a recompute gave "the same value as the agent's report",
 * a cross check is "two models agree", a read is "checked by reading" (K6.13).
 */

type EvidenceText = { key: string; values?: Record<string, string | number> }
type EvidenceKind = "command" | "recompute" | "cross" | "review" | "read" | "legacy" | "stale"
export type EvidenceRow = { id: string; name: string; value: string; mono?: boolean }
type EvidenceDiffer = { candidateModel: string; candidateResult: string; verifierModel: string; verifierResult: string }
export type EvidenceView = {
  kind: EvidenceKind
  /** The row's sentence: the kind in words, or why the evidence is no longer valid. */
  line: EvidenceText
  atMs: number | null
  covers: string | null
  /** The whole evidence, for the popover; empty when there is nothing more than the line. */
  rows: EvidenceRow[]
  /** A cross check whose two results differ (U1b.5): both values and both models. */
  differ: EvidenceDiffer | null
  testWarning?: boolean
  /** Tests it left out, in the words of the counts: a pass that skipped some says so beside itself, not only in its details. */
  skippedTests?: EvidenceText
  /** Number of touched protected paths. */
  changedTests?: number
}

type Check = NonNullable<ProjectsOverviewTask["check"]>
const K = "studio.coordinator.evidence."
const KINDS = new Set(["command", "recompute", "cross", "review", "read"])
const STALE = new Set(["new_turn", "requirement_changed", "candidate_changed", "target_moved", "file_changed"])

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null
/** C-D2 0007: a model as people read it ("Claude Opus 5.5"), never its raw id. */
const modelName = (value: unknown) => {
  const name = text(value)
  // Only an id ("provider:model", no spaces) is turned into a name; a name the engine already gives stays as it is.
  return name && /^[a-z0-9-]+:\S+$/i.test(name) ? formatCodevalancheStudioModelIdAsName(name) : name
}

/** The kind's words (U1b.1), shared by the band's row and the "Merge?" card. */
export function codevalancheStudioEvidenceKindKey(kind: string): string {
  return `${K}kind.${KINDS.has(kind) ? kind : "legacy"}`
}

/** Protected paths touched, even when the command ran a different suite. */
function codevalancheStudioEvidenceChangedTests(evidence: NonNullable<Check["evidence"]> | null | undefined): string[] {
  return (evidence?.changedTests ?? []).map(path => text(path)).filter((path): path is string => path !== null)
}

/**
 * The cross check's two results when they do not agree, else null. The engine compared them by the task's own
 * criterion (a tolerance, a number written two ways), so a check it passed is an agreement, whatever the texts look like.
 */
function differOf(check: Check, evidence: NonNullable<Check["evidence"]>): EvidenceDiffer | null {
  if (evidence.kind !== "cross") return null
  const candidateResult = text(evidence.candidateResult), verifierResult = text(evidence.verifierResult)
  if (candidateResult === null || verifierResult === null) return null
  if (evidence.refusal !== "results_differ" && (check.outcome === "passed" || candidateResult === verifierResult)) return null
  return { candidateModel: modelName(evidence.candidateModel) ?? "", candidateResult, verifierModel: modelName(evidence.verifierModel) ?? "", verifierResult }
}

const revision = (sha?: string | null) => sha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha) ? sha.slice(0, 12) : null

/** A warning can accompany a failed or inconclusive check without a pass caption. */
export function testChangeRows(check: Check | undefined, t: (key: string) => string): EvidenceRow[] {
  const evidence = check?.evidence
  if (!evidence || check?.rerunning || !revision(evidence.candidateCommit)) return []
  const rows: EvidenceRow[] = []
  for (const id of ["removed", "disabled"] as const) {
    const paths = evidence.testChanges?.[id]
    const value = Array.isArray(paths) ? paths.map(text).filter(Boolean).join("\n") : ""
    if (value) rows.push({ id, name: t(`${K}row.${id}`), value, mono: true })
  }
  return rows
}

/** Only format the engine's submodule diagnostic. Keep any reviewer's own words. */
export function codevalancheStudioSubmoduleNote(note: string, reason: string | null | undefined) {
  const match = /^(submodule_work|submodule_unavailable): ([^\n]+)(?:\n([\s\S]*))?$/u.exec(note)
  if (!match || (reason !== "git" && reason !== match[1])) return null
  const key = match[1] === "submodule_work"
    ? "studio.coordinator.evidence.submoduleWork" as const
    : "studio.coordinator.evidence.submoduleUnavailable" as const
  return { key, values: { path: match[2] }, review: match[3]?.trim() }
}

const REASONS: Readonly<Record<string, string>> = {
  timeout: "timeout", not_started: "not_started", command_not_found: "not_started", no_tests_run: "no_tests_run",
  agent_tests_failed: "agent_tests_failed", check_output_unavailable: "no_output",
  candidate_changed_during_check: "changed", file_changed: "changed",
  work_incomplete: "incomplete", files_unknown: "incomplete", changes_unconfirmed: "incomplete",
  submodule_work: "incomplete", submodule_unavailable: "incomplete",
}

/** P27: the counts of a pass that skipped tests; null when none was, or when it no longer counts. */
export function codevalancheStudioSkippedTests(check: Check | null | undefined): EvidenceText | null {
  const tests = check?.evidence?.tests
  if (!tests?.skipped || check?.outcome !== "passed" || check.verification === "stale") return null
  const { passed, failed, cancelled, skipped } = tests
  return { key: `${K}tests`, values: { passed: formatCodevalancheStudioNumber(passed ?? 0), failed: formatCodevalancheStudioNumber((failed ?? 0) + (cancelled ?? 0)), skipped: formatCodevalancheStudioNumber(skipped) } }
}

/** F10: every problem the check found, in the reviewer's words. */
export function codevalancheStudioCheckProblems(check: Check | null | undefined): string[] {
  return (check?.evidence?.problems ?? []).map(text).filter((problem): problem is string => problem !== null)
}

/** F10: what the app saw when the work did not pass, with the time; empty when nothing was run or read. */
export function codevalancheStudioFailedCheckRows(check: Check | null | undefined, t: (key: string) => string): EvidenceRow[] {
  const evidence = check?.evidence
  if (!check || !evidence || !KINDS.has(evidence.kind)) return []
  const reason = REASONS[check.reason ?? ""]
  return [...testChangeRows(check, t), ...(reason ? [{ id: "reason", name: t(`${K}row.reason`), value: t(`${K}reason.${reason}`) }] : []), ...rowsOf(evidence, t),
    ...(typeof evidence.endedAtMs === "number" ? [{ id: "time", name: t(`${K}row.time`), value: formatCodevalancheStudioDateTime(evidence.endedAtMs) }] : [])]
}

/** Its last check failed on the work as it is, and the Coordinator has not sent it back yet: not work that waits for a check. */
export const isCodevalancheStudioCheckFailed = (check: Check | null | undefined): boolean =>
  check?.outcome === "failed" && check.verification !== "stale" && !check.checking && !check.rerunning

/** The title of work that waits for the owner: it failed, or nobody could check it. */
export const codevalancheStudioUncheckedTitleKey = (check: Check | null | undefined) =>
  check?.outcome === "failed" ? "studio.coordinator.evidence.failedTitle" as const : "studio.coordinator.band.unverifiedPlain" as const

function rowsOf(evidence: NonNullable<Check["evidence"]>, t: (key: string) => string): EvidenceRow[] {
  const rows: EvidenceRow[] = []
  const add = (id: string, value: string | null | undefined, mono = false) => { if (value) rows.push({ id, name: t(`${K}row.${id}`), value, mono }) }
  add("problems", (evidence.problems ?? []).map(text).filter(Boolean).join("\n"))
  add("covers", text(evidence.covers))
  if (revision(evidence.candidateCommit)) {
    add("revision", revision(evidence.candidateCommit), true)
    add("base", revision(evidence.targetSha), true)
  }
  add("command", text(evidence.command), true)
  if (typeof evidence.exitCode === "number") add("exitCode", String(evidence.exitCode), true)
  if (evidence.tests) {
    const count = (value?: number) => formatCodevalancheStudioNumber(value ?? 0), { passed, failed, skipped, cancelled } = evidence.tests
    const values: Record<string, string> = { passed: count(passed), failed: count((failed ?? 0) + (cancelled ?? 0)), skipped: count(skipped) }
    add("tests", t(`${K}tests`).replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole))
  }
  if (evidence.kind === "command" || evidence.kind === "recompute") add("where", t(`${K}where`))
  if (evidence.kind === "review") {
    add("review", text(evidence.review))
    add("author", modelName(evidence.candidateModel))
    add("reviewer", modelName(evidence.verifierModel))
  }
  add("reported", text(evidence.reportedResult), true)
  add("observed", text(evidence.observedOutput), true)
  if (evidence.kind === "cross") {
    const candidate = text(evidence.candidateResult), verifier = text(evidence.verifierResult)
    if (candidate !== null) add("candidate", `${modelName(evidence.candidateModel) ?? ""}: ${candidate}`.trim())
    if (verifier !== null) add("verifier", `${modelName(evidence.verifierModel) ?? ""}: ${verifier}`.trim())
    // D2.2: in a folder without git the second model could see the first one's files.
    if (evidence.sharedFolder === true) add("shared", t(`${K}sharedFolder`))
  }
  const files = (evidence.files ?? []).map(file => {
    const path = text(file?.path)
    const digest = !evidence.candidateCommit && file?.sha256?.length === 64 && revision(file.sha256)
    return path && digest ? `${path} · SHA-256 ${digest}` : path
  }).filter((path): path is string => path !== null)
  if (files.length) add("files", files.join("\n"), true)
  const changedTests = codevalancheStudioEvidenceChangedTests(evidence)
  if (changedTests.length) add("changedTests", changedTests.join("\n"), true)
  add("output", typeof evidence.outputTail === "string" && evidence.outputTail.trim() ? evidence.outputTail.replace(/\s+$/, "") : null, true)
  return rows
}

/**
 * What the agent's row shows about its check, or null when the check carries none of the app's
 * evidence (an older engine, or a check that did not pass and has no cross values to show).
 */
export function codevalancheStudioEvidence(check: Check | null | undefined, t: (key: string) => string): EvidenceView | null {
  const view = evidenceView(check, t)
  if (!view || !view.rows.length) return view
  const skippedTests = view.differ ? null : codevalancheStudioSkippedTests(check)
  if (skippedTests) view.skippedTests = skippedTests
  const changedTests = codevalancheStudioEvidenceChangedTests(check?.evidence).length
  if (changedTests) view.changedTests = changedTests
  const warnings = testChangeRows(check ?? undefined, t)
  if (warnings.length) {
    view.testWarning = true
    view.rows.unshift(...warnings)
  }
  return view
}

function evidenceView(check: Check | null | undefined, t: (key: string) => string): EvidenceView | null {
  if (!check) return null
  const evidence = check.evidence ?? null
  const atMs = typeof evidence?.endedAtMs === "number" ? evidence.endedAtMs : typeof check.atMs === "number" ? check.atMs : null
  const covers = text(evidence?.covers)
  // Round 4: the app is checking the new version again right now, so the old evidence is not "no longer valid" news.
  if (check.verification === "stale" && check.rerunning === true)
    return { kind: "stale", line: { key: `${K}rechecking` }, atMs, covers, rows: [], differ: null }
  if (check.verification === "stale") {
    const reason = check.staleReason && STALE.has(check.staleReason) ? check.staleReason : "other"
    return { kind: "stale", line: { key: `${K}stale`, values: { reason: t(`${K}staleReason.${reason}`) } }, atMs, covers,
      rows: evidence ? rowsOf(evidence, t) : [], differ: null }
  }
  if (check.verification === "passed_legacy") return { kind: "legacy", line: { key: `${K}kind.legacy` }, atMs, covers, rows: [], differ: null }
  if (!evidence || !KINDS.has(evidence.kind)) return null
  const differ = differOf(check, evidence)
  if (differ) return { kind: "cross", line: { key: `${K}differ`, values: differ }, atMs, covers, rows: rowsOf(evidence, t), differ }
  if (check.outcome !== "passed") return null
  return { kind: evidence.kind as EvidenceKind, line: { key: codevalancheStudioEvidenceKindKey(evidence.kind) }, atMs, covers, rows: rowsOf(evidence, t), differ: null }
}

/** The clock time of the check, in the interface's locale (no seconds). */
export function formatCodevalancheStudioEvidenceTime(atMs: number | null, locale?: string): string | null {
  if (atMs === null || !Number.isFinite(atMs)) return null
  try { return new Intl.DateTimeFormat(locale || undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(atMs)) } catch { return null }
}
