/**
 * What an agent's card says is what its latest task did. The engine reads the same
 * journals in `codevalanche-agent-runtime/tests/subagent_reports.rs`.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { foldCodevalancheAgentRunSteps } = await import("../../lib/agent/codevalancheAgentRunSteps.ts")
const { foldCodevalancheAgentSubagentTranscript } = await import("../../lib/agent/codevalancheAgentSubagentTranscripts.ts")

type Case = { events: CodevalancheAgentEvent[]; expect: Record<string, Record<string, string | null>> }

function readJournals(file: string) {
  const cases = JSON.parse(readFileSync(new URL(`../fixtures/fn3-agent-runtime/${file}`, import.meta.url), "utf8")) as Record<string, Case>
  for (const [name, { events, expect }] of Object.entries(cases)) {
    test(name, () => {
      const last = events.at(-1)!
      const state = last.kind === "run.finished" ? { status: "finished" as const, finishedAt: last.ts } : undefined
      for (const [child, fields] of Object.entries(expect)) {
        const card = foldCodevalancheAgentSubagentTranscript(events, child, { state })
        const row = foldCodevalancheAgentRunSteps(events).steps.find((step) => step.id === `subagent:${child}`)
        const shown: Record<string, unknown> = { ...card, rowResult: row?.subagent?.result ?? null }
        assert.deepEqual(Object.fromEntries(Object.keys(fields).map((field) => [field, shown[field]])), fields, child)
      }
    })
  }
}

readJournals("codex-later-tasks.json")
readJournals("claude-nested-agents.json")
