import type { CodevalancheAgentRunStepsSnapshot } from "@/lib/agent/codevalancheAgentRunSteps"

// Recognise direct test invocations only. Never infer the platform from a host,
// a file name or a prompt. Do not copy arguments, output or secrets into chat.
const runners = /^(cargo test|npm test|npm run test|pnpm test|yarn test|bun test|node --test|pytest|python -m pytest|python3 -m pytest|go test|dotnet test|npx vitest run|npx playwright test)(?:[ \t]|$)/
const compound = /[;&|<>$\x60\r\n]/

// Listing tests or printing help can exit successfully without running a test.
// Keep the displayed name independent of the command's private arguments.
const informational = /^(?:--(?:help|version|dry-run|dryRun|list|list-tests|listTests|showConfig|collect-only|collectonly|co|fixtures|fixtures-per-test|setup-plan|markers|no-run)|-h)(?:=|$)/i

function testRunner(label: string) {
  const command = label.trim()
  const runner = runners.exec(command)?.[1]
  if (!runner) return null
  const args = command.slice(runner.length).split(/[ \t]+/)
  for (const raw of args) {
    const arg = raw.replace(/['"]/g, "")
    if (informational.test(arg) || (runner === "go test" && /^-(?:test\.)?list(?:=|$)/.test(arg))) return null
  }
  return runner
}

export function reviewCommands(runId: string, snapshot: CodevalancheAgentRunStepsSnapshot | null) {
  if (!snapshot?.settled || snapshot.runId !== runId) return null
  return snapshot.steps.flatMap((step, position) => {
    if (step.kind !== "command" || step.outputHidden || compound.test(step.label)) return []
    const runner = testRunner(step.label)
    if (!runner) return []
    const outcome = step.review || step.background === "running" ? "inconclusive"
      : step.status === "failed" ? "failed"
      : step.status !== "done" || step.exitCode == null
        ? "inconclusive" : step.exitCode === 0 ? "done" : "failed"
    return [{ runner, position, step, outcome } as const]
  })
}

// Keep references only, scoped to this window. Read the original steps again
// when comparing. No command arguments go into storage or the repair draft.
type Reference = { runId: string; at: number; steps: string[] }
const comparisons = new Map<string, Reference>()
export function rememberChecks(scope: string, reference: Reference) {
  comparisons.delete(scope)
  comparisons.set(scope, reference)
  if (comparisons.size > 24) comparisons.delete(comparisons.keys().next().value!)
}
export function priorChecks(scope: string | undefined, runId: string, at: number) {
  const prior = scope && comparisons.get(scope)
  return prior && prior.runId !== runId && prior.at < at ? prior : null
}

type Commands = ReturnType<typeof reviewCommands>
export function compareChecks(previous: Commands, selected: string[], current: Commands, incomplete: boolean) {
  return previous?.filter(item => selected.includes(item.step.id)).map(item => {
    const matches = current?.filter(row => row.step.label === item.step.label)
    // An ambiguous repeat, partial history or clipped label cannot prove a rerun.
    const after = !incomplete && matches?.length === 1 && !/…|\.\.\.|redacted|\*{3}/iu.test(item.step.label)
      && item.step.label.length < 240 ? matches[0].outcome : "inconclusive"
    return { position: item.position, runner: item.runner, before: item.outcome, after }
  }) ?? []
}

export function workChecks(runId: string, snapshot: CodevalancheAgentRunStepsSnapshot | null) {
  if (!snapshot?.settled || snapshot.runId !== runId) return null
  const checks = reviewCommands(runId, snapshot)!.map(({ runner, outcome }) => ({ runner, outcome }))
  return { checks, incomplete: snapshot.omittedStepCount > 0 || snapshot.totalStepCount !== snapshot.steps.length }
}

export function appendWorkRequest(editor: HTMLTextAreaElement | null, change: (text: string) => void, request: string) {
  if (!editor?.isConnected || editor.disabled || editor.readOnly) return false
  const draft = editor.value
  const next = draft ? draft + "\n\n" + request : request
  if (editor.maxLength >= 0 && next.length > editor.maxLength) return false
  if (!draft.endsWith(request)) change(next)
  return true
}
