// L7a2 oracle: what the harness's automation tools answer, run on Node's real
// code (`workspaceAgentToolAutomationTools.ts`) over a real workspace store:
// the definitions Node's own create wrote (with their permission rules), runs
// recorded through Node's own run ledger, and the four tools over awkward
// inputs. Writes `tests/fixtures/fn7-automations/automation-tools-node.json`,
// which the automation domain (`desktop/domains/automations/src/agent_tools.rs`)
// replays against the same two files.
//
// It needs the workspace store's atomic-write host: build the debug
// `codevalanche-native-host` and point CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH at it.
//
//   node --experimental-strip-types scripts/fn7/automation-tools-oracle.mts
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { registerRepositoryImportResolution } from "../../tests/_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const repo = path.resolve(import.meta.dirname, "../..")
const root = fs.mkdtempSync(path.join(os.tmpdir(), "automation-tools-oracle-"))
process.env.CODEVALANCHE_WORKSPACE_ROOT = root
process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
process.env.NODE_ENV ??= "test"

const tools = await import("../../lib/codevalanche/workspace/workspaceAgentToolAutomationTools.ts")
const store = await import("../../lib/desktop/codevalancheDesktopAutomationStore.ts")
const { createCodevalancheWorkspace } = await import("../../lib/codevalanche/workspace/workspaceStore.ts")

const workspace = await createCodevalancheWorkspace({ name: "Automation tools oracle", templateId: "general_code_project" })
const BINDING = {
  nativePermission: { contractId: "codex", value: ":workspace", native: { permissions: ":workspace" } },
  modelId: "codex:gpt-5.6-sol", connectionId: "connection-oracle", harnessId: "codex", reasoningEffort: "high",
} as const
const create = (name: string, extra: Record<string, unknown> = {}) => store.createCodevalancheDesktopAutomation({
  workspaceRoot: workspace.rootDir, workspaceId: workspace.id,
  draft: {
    name, description: `About ${name}.`, instructions: `Do the ${name} work.\nSecond line.`,
    trigger: { type: "schedule", preset: "daily", time: "09:30" }, ...BINDING, ...extra,
  } as never,
})
const nightly = await create("Nightly check")
const weekly = await create("Weekly digest", { trigger: { type: "schedule", preset: "weekly", weekday: 1, time: "08:00" }, enabled: false, retryPolicy: { strategy: "fixed", maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 1000, retryCanceled: false }, cooldown: { enabled: true, afterConsecutiveFailures: 2, cooldownMs: 1_800_000 } })
const bare = await create("Bare minimum", { enabled: false, nativePermission: undefined, connectionId: undefined, harnessId: undefined, reasoningEffort: undefined })
const retention = await create("Thread retention", { kind: "thread_retention", enabled: true, nativePermission: undefined })
const listed = await store.listCodevalancheDesktopAutomations({ workspaceRoot: workspace.rootDir })
if (listed.length !== 4) throw new Error(`expected 4 automations, found ${listed.length}`)

// The file as Node wrote it, with stable ids and stamps (nothing else changes):
// and a legacy row enabled without a permission, which reads back disabled.
const automationsFile = path.join(workspace.rootDir, ".creator", "automations", "automations.json")
const names = new Map<string, string>([[nightly.id, "atm_nightly"], [weekly.id, "atm_weekly"], [bare.id, "atm_bare"], [retention.id, "atm_retention"]])
let text = fs.readFileSync(automationsFile, "utf8")
for (const [id, name] of names) text = text.split(id).join(name)
const rows = JSON.parse(text) as Array<Record<string, unknown>>
rows.forEach((row, index) => { row.createdAt = `2026-08-0${index + 1}T10:00:00.000Z`; row.updatedAt = `2026-08-0${index + 1}T11:00:00.000Z` })
rows.find((row) => row.id === "atm_bare")!.enabled = true
fs.writeFileSync(automationsFile, JSON.stringify(rows, null, 2) + "\n")

const definitionOf = (automation: typeof nightly, revision: number) => ({ ...store.captureCodevalancheDesktopAutomationRunDefinition(automation as never), revision })
const long = (unit: string, length: number) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length)
const runRows = [
  { runId: "arun_1", automationId: "atm_nightly", conversationId: "cwc_1", triggerFired: "schedule", startedAt: "2026-08-09T09:30:00.000Z", finishedAt: "2026-08-09T09:31:00.000Z", outcome: "success", mode: "local", findings: [{ id: "f1", title: "One", severity: "low" }], changedPaths: ["a.ts", "b.ts"], summary: "All good.", agentRunId: "agentrun_1", resolvedModelId: "codex:gpt-5.6-sol", attempt: 1, rootRunId: "arun_1" },
  { runId: "arun_2", automationId: "atm_nightly", triggerFired: "schedule", startedAt: "2026-08-08T09:30:00.000Z", finishedAt: "2026-08-08T09:30:30.000Z", outcome: "failed", mode: "local", findings: [], changedPaths: [], error: "boom", attempt: 1, rootRunId: "arun_2", retryScheduledFor: "2026-08-08T09:35:00.000Z" },
  { runId: "arun_3", automationId: "atm_nightly", triggerFired: "retry", startedAt: "2026-08-08T09:35:00.000Z", finishedAt: "2026-08-08T09:36:00.000Z", outcome: "failed", mode: "local", findings: [], changedPaths: [], error: long("e", 2_000), summary: long("s", 4_050), attempt: 2, rootRunId: "arun_2", retryOfRunId: "arun_2", retryAttemptsExhausted: true },
  { runId: "arun_4", automationId: "atm_weekly", triggerFired: "manual", startedAt: "2026-08-07T08:00:00.000Z", outcome: "running", mode: "worktree", findings: [], changedPaths: [], cancelRequestedAt: "2026-08-07T08:00:10.000Z" },
  { runId: "arun_5", automationId: "atm_weekly", triggerFired: "schedule", startedAt: "2026-08-06T08:00:00.000Z", finishedAt: "2026-08-06T08:00:20.000Z", outcome: "canceled", mode: "local", findings: [], changedPaths: [], canceledAt: "2026-08-06T08:00:20.000Z", interruptedByRestart: true },
  { runId: "arun_6", automationId: "atm_weekly", triggerFired: "catch_up", startedAt: "2026-08-05T08:00:00.000Z", finishedAt: "2026-08-05T08:00:01.000Z", outcome: "skipped", skipReason: "previous_run_running", mode: "local", findings: [], changedPaths: [] },
  { runId: "arun_7", automationId: "atm_retention", triggerFired: "schedule", startedAt: "2026-08-04T08:00:00.000Z", finishedAt: "2026-08-04T08:00:01.000Z", outcome: "no_findings", mode: "local", findings: [], changedPaths: [], summary: "Retention found no inactive conversations to archive." },
  { runId: "arun_8", automationId: "atm_nightly", triggerFired: "schedule", startedAt: "2026-08-03T09:30:00.000Z", finishedAt: "2026-08-03T09:31:00.000Z", outcome: "success", mode: "local", findings: [], changedPaths: [], summary: "Older.", definition: definitionOf(nightly, 2) },
]
for (const run of runRows) await store.recordCodevalancheDesktopAutomationRun({ workspaceRoot: workspace.rootDir, run: run as never })
const runsFile = path.join(workspace.rootDir, ".creator", "automations", "runs.json")

type Case = { tool: string; input: unknown; grant?: boolean }
const cases: Case[] = [
  { tool: "list", input: {} }, { tool: "list", input: { limit: 1 } }, { tool: "list", input: { limit: 3 } }, { tool: "list", input: { limit: 50 } },
  { tool: "list", input: { limit: 0 } }, { tool: "list", input: { limit: 51 } }, { tool: "list", input: { limit: 1.5 } }, { tool: "list", input: { limit: "3" } },
  { tool: "list", input: { unknownKey: true, limit: 2 } },
  { tool: "read", input: { automationId: "atm_nightly" } }, { tool: "read", input: { automationId: "atm_nightly", runLimit: 0 } },
  { tool: "read", input: { automationId: "atm_nightly", runLimit: 2 } }, { tool: "read", input: { automationId: "atm_nightly", runLimit: 20 } },
  { tool: "read", input: { automationId: "atm_weekly" } }, { tool: "read", input: { automationId: "atm_bare" } }, { tool: "read", input: { automationId: "atm_retention" } },
  { tool: "read", input: { automationId: "atm_missing" } }, { tool: "read", input: {} }, { tool: "read", input: { automationId: "" } },
  { tool: "read", input: { automationId: "x".repeat(201) } }, { tool: "read", input: { automationId: "atm_nightly", runLimit: 21 } },
  { tool: "runs", input: {} }, { tool: "runs", input: { automationId: "atm_nightly" } }, { tool: "runs", input: { limit: 2 } },
  { tool: "runs", input: { automationId: "atm_weekly", limit: 1 } }, { tool: "runs", input: { automationId: "atm_missing" } },
  { tool: "runs", input: { limit: 0 } }, { tool: "runs", input: { limit: 51 } }, { tool: "runs", input: { automationId: "" } },
  { tool: "set_enabled", input: { automationId: "atm_weekly", enabled: true } },
  { tool: "set_enabled", input: { automationId: "atm_weekly", enabled: true }, grant: false },
  { tool: "set_enabled", input: { automationId: "atm_missing", enabled: true }, grant: true },
  { tool: "set_enabled", input: { automationId: "atm_weekly", enabled: "yes" }, grant: true },
  // The one mutation, last: it changes the file the cases above read.
  { tool: "set_enabled", input: { automationId: "atm_nightly", enabled: false }, grant: true },
]
const run = async (c: Case) => {
  try {
    const grant = c.grant === undefined ? null : c.grant ? ({ id: "grant" } as never) : null
    const result = c.tool === "list" ? await tools.codevalancheListAutomationsTool(workspace.id, c.input as never)
      : c.tool === "read" ? await tools.codevalancheReadAutomationTool(workspace.id, c.input as never)
      : c.tool === "runs" ? await tools.codevalancheListAutomationRunsTool(workspace.id, c.input as never)
      : await tools.codevalancheSetAutomationEnabledTool(workspace.id, c.input as never, grant)
    const plain = JSON.parse(JSON.stringify(result))
    if (c.tool === "set_enabled" && plain.payload?.automation) plain.payload.automation.updatedAt = "$written"
    return { ok: true, result: plain }
  } catch (error) {
    const message = (error as Error).message
    // A schema refusal is a ZodError whose text is the library's; what is kept is that it was one.
    return { ok: false, error: (error as Error).name === "ZodError" ? { zod: true } : { message } }
  }
}
const before = fs.readFileSync(automationsFile, "utf8")
const results = [] as unknown[]
for (const c of cases) results.push({ ...c, answer: await run(c) })

const out = path.join(repo, "tests/fixtures/fn7-automations/automation-tools-node.json")
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, JSON.stringify({
  files: { "automations.json": before, "runs.json": fs.readFileSync(runsFile, "utf8") },
  cases: results,
  // The file after the granted toggle, with the wall-clock stamp it wrote named.
  after: JSON.parse(fs.readFileSync(automationsFile, "utf8")).map((row: Record<string, unknown>) => ({ ...row, updatedAt: row.updatedAt === rows.find((r) => r.id === row.id)?.updatedAt ? row.updatedAt : "$written" })),
}, null, 2) + "\n")
fs.rmSync(root, { recursive: true, force: true })
console.log(`wrote ${path.relative(repo, out)}: ${results.length} cases`)
