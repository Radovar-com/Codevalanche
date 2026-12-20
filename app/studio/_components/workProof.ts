import type { CodevalancheAgentRunStep, CodevalancheAgentRunStepsSnapshot } from "@/lib/agent/codevalancheAgentRunSteps"
import type { TurnProof } from "./agentTurnJournalClient.ts"
import { compareChecks, reviewCommands, workChecks } from "./workChecks.ts"
import { libtestReport } from "./workLibtest.ts"

// Only compare a complete, named test plan. Use the already redacted
// step projection. Never copy a stack trace or command arguments to the card.
function report(runner: string, step: CodevalancheAgentRunStep, failed: boolean) {
  if (!step.output || step.output.omittedLineCount || step.background || step.review || step.outputHidden) return null
  const { lines } = step.output
  if (runner === "cargo test") return libtestReport(step.label, lines, failed)
  if (runner !== "node --test" || lines[0] !== "TAP version 13"
    || /(?:^|\s)["']?--test-(?:only|name-pattern|skip-pattern|shard)\b/u.test(step.label)
    || lines.some(line => line.startsWith("# 'only' and 'runOnly'") || /^# suites (?!0$)/u.test(line))) return null
  const tests = new Map<string, boolean>()
  let failures = 0
  for (const line of lines) {
    const row = /^(not )?ok (\d+) - (.+)$/u.exec(line)
    if (!row) {
      if (/^(?:not )?ok\b|^Bail out!/u.test(line)) return null
      continue
    }
    const name = row[3]
    if (!name.trim() || /#|…|\.\.\.|redacted|\*{3}|[\u202a-\u202e\u2066-\u2069]/iu.test(name)
      || tests.has(name) || Number(row[2]) !== tests.size + 1) return null
    tests.set(name, !row[1])
    if (row[1]) failures++
  }
  const totals = ["1.." + tests.size, "# tests " + tests.size, "# pass " + (tests.size - failures),
    "# fail " + failures, "# cancelled 0", "# skipped 0", "# todo 0"]
  const reported = lines.filter(line => /^(?:\d+\.\.|# (?:tests|pass|fail|cancelled|skipped|todo) )/u.test(line))
  if (!tests.size || totals.length !== reported.length || totals.some((total,i) => reported[i] !== total)) return null
  return tests
}

type Snapshot = CodevalancheAgentRunStepsSnapshot | null
type Reference = { runId: string; steps: string[] }

export function checkVersion(now: NonNullable<Snapshot>, proof: TurnProof, position: number, started: number) {
  if (proof.current == null) return "unconfirmed"
  const later = now.steps.slice(position + 1)
  if (!proof.current || later.some(step => step.kind === "file_edit")
    || (proof.modifiedMs !== null && proof.modifiedMs >= started)) return "changed"
  if (proof.modifiedMs === null || proof.removed.length || proof.disabled.length || proof.omitted
    || proof.details?.some(item => item.kind !== "moved")
    || !(started >= proof.createdAtMs && started <= proof.updatedAtMs)
    || later.some(step => ["command","tool","subagent","computer_use"].includes(step.kind))) return "unconfirmed"
  return "current"
}

export function checkEvidence(ref: Reference, before: Snapshot, runId: string, now: Snapshot, proof: TurnProof | null) {
  const old = reviewCommands(ref.runId, before)
  const current = reviewCommands(runId, now)
  const partial = workChecks(runId, now)?.incomplete !== false || workChecks(ref.runId, before)?.incomplete !== false
  return compareChecks(old, ref.steps, current, partial).map(row => {
    const first = before!.steps[row.position]
    const second = current?.find(item => item.step.label === first.label)
    const previous = row.before === "failed" && first.exitCode === (row.runner === "cargo test" ? 101 : 1)
      ? report(row.runner,first,true) : null
    const failures = [...(previous ?? [])].filter(([,passed]) => !passed).map(([name]) => name)
    const name = failures.join(" · ")
    const started = Date.parse(second?.step.startedAt ?? "")
    const checkedAt = row.after !== "inconclusive" && Number.isFinite(started) ? started : null
    const unconfirmed = { ...row, name, checkedAt, state:"unconfirmed" } as const
    if (!second || partial || row.after === "inconclusive" || !proof || proof.current == null
      || before!.steps.filter(step => step.label === first.label).length !== 1
      || now!.steps.filter(step => step.label === first.label).length !== 1) return unconfirmed
    const state = checkVersion(now!,proof,second.position,started)
    if (state !== "current") return { ...unconfirmed, state }
    if (!previous || !failures.length) return unconfirmed
    const next = report(row.runner,second.step,false)
    if (row.after !== "done" || !next || ![...previous.keys()].every(title => next.get(title))
      || [...next.values()].includes(false)) return unconfirmed
    return { ...unconfirmed, state:"passed" } as const
  })
}
