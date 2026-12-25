/**
 * Review A3-01 / A3-02 (22 Oct 2026): approving `preview_start` runs the
 * project's own code on this computer. The run card said "Terminal command ·
 * preview_start" and the Projects attention list showed `remote.execute`, an
 * English sentence or "Projects", so the person did not learn what they approved.
 */
import assert from "node:assert/strict"
import { readdirSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import test from "node:test"

import "./helpers/codevalancheLocalizationTestBundles.mts"

import {
  createEmptyCodevalancheAgentRunState,
  reduceCodevalancheAgentRunState,
  type CodevalancheAgentEvent,
} from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import { buildCodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import {
  CODEVALANCHE_PREVIEW_START_APPROVAL_LABEL,
  CODEVALANCHE_PREVIEW_START_APPROVAL_REASON,
  isCodevalancheAgentPreviewStartApproval,
} from "../lib/agent/codevalancheAgentPreviewStartApproval.ts"
import { buildCodevalancheResponseTimelineParts } from "../app/studio/_components/codevalancheResponseTimelineModel.ts"
import { resolveProjectsAttentionLabelKey } from "../lib/projects/codevalancheProjectsAttentionLabel.ts"

const codexPreview = { harnessId: "codex", method: "item/tool/call", title: "Start preview server", commandPreview: "preview_start", cwd: "C:\\w" }
const claudePreview = { harnessId: "claude-code", method: "mcp__codevalanche_permission__preview_start", title: "Use mcp__codevalanche_permission__preview_start", cwd: "C:\\w" }

test("a preview start is recognized from the harness's native request only", () => {
  assert.equal(isCodevalancheAgentPreviewStartApproval(codexPreview), true)
  assert.equal(isCodevalancheAgentPreviewStartApproval(claudePreview), true)
  assert.equal(isCodevalancheAgentPreviewStartApproval({ ...codexPreview, method: "item/commandExecution/requestApproval" }), false, "a shell command named preview_start is a command")
  assert.equal(isCodevalancheAgentPreviewStartApproval({ harnessId: "claude-code", method: "Bash", commandPreview: "preview_start" }), false)
  assert.equal(isCodevalancheAgentPreviewStartApproval({ harnessId: "claude-code", method: "mcp__codevalanche_permission__preview_stop" }), false)
  assert.equal(isCodevalancheAgentPreviewStartApproval(undefined), false)
})

function approvalPart(scope: string, nativeRequest: Record<string, unknown>, reason?: string) {
  const event = (seq: number, kind: string, payload: unknown) => ({
    v: 1, runId: "run_preview", seq, ts: new Date(Date.UTC(2026, 9, 22, 10, 0, seq)).toISOString(), kind, payloadV: 1, payload,
  }) as unknown as CodevalancheAgentEvent
  const events = [
    event(1, "run.started", { actor: { id: "local-user", kind: "local_user" }, permissionSnapshot: [], workspace: { id: "cws", rootRef: "local:C:\\w" } }),
    event(2, "tool.requested", { toolCallId: "external_run_preview", capabilityId: "external_agent.run", providerId: "external-agent", input: {} }),
    event(3, "tool.started", { toolCallId: "external_run_preview", capabilityId: "external_agent.run", providerId: "external-agent" }),
    event(4, "approval.requested", { approvalId: "native_codex_run_preview_1", scope, ...(reason ? { reason } : {}), nativeRequest,
      grant: "ask", boundary: "provider", toolCallId: "external_run_preview" }),
  ]
  let state = createEmptyCodevalancheAgentRunState()
  for (const next of events) state = reduceCodevalancheAgentRunState(state, next)
  const projection = buildCodevalancheAgentStudioProjection({ state, events })
  const parts = buildCodevalancheResponseTimelineParts({ projection, runningElapsedMs: 1_000, showLiveStatus: true,
    runningReviewCompare: null, workspaceRevisionNotice: null } as never)
  const row = parts.find((part) => part.kind === "approval")
  assert.ok(row && row.kind === "approval")
  return { row, projection }
}

test("A3-01: the preview approval card says what approving does, not a raw tool name", () => {
  for (const [scope, request] of [["terminal.exec", codexPreview], ["remote.execute", claudePreview]] as const) {
    const { row, projection } = approvalPart(scope, request, scope === "terminal.exec" ? CODEVALANCHE_PREVIEW_START_APPROVAL_REASON : undefined)
    assert.equal(projection.pendingApproval?.previewStart, true)
    assert.equal(row.scopeLabel, "Preview server")
    assert.equal(row.riskLabel, "High risk")
    assert.equal(row.commandPreview, null, "no raw preview_start box")
    assert.match(row.detail ?? "", /runs on this computer, outside the agent's protection/u)
  }
  const command = approvalPart("terminal.exec", { harnessId: "codex", method: "item/commandExecution/requestApproval", commandPreview: "npm test" }).row
  assert.equal(command.scopeLabel, "Terminal command")
  assert.equal(command.commandPreview, "npm test")
  assert.equal(command.detail, null)
})

test("A3-02: approval tokens in the Projects attention list read as sentences; the agent's own words stay", () => {
  assert.equal(resolveProjectsAttentionLabelKey("remote.execute"), "studio.projects.attention.requestTool")
  assert.equal(resolveProjectsAttentionLabelKey("terminal.exec"), "studio.projects.attention.requestTerminal")
  assert.equal(resolveProjectsAttentionLabelKey("fs.write"), "studio.projects.attention.requestFileChanges")
  assert.equal(resolveProjectsAttentionLabelKey("plugin.execute"), "studio.projects.attention.requestTool")
  assert.equal(resolveProjectsAttentionLabelKey(CODEVALANCHE_PREVIEW_START_APPROVAL_LABEL), "studio.projects.attention.requestPreviewStart")
  assert.equal(resolveProjectsAttentionLabelKey(CODEVALANCHE_PREVIEW_START_APPROVAL_REASON), "studio.projects.attention.requestPreviewStart", "already-journaled Codex labels")
  assert.equal(resolveProjectsAttentionLabelKey("Projects"), "studio.projects.attention.requestApproval")
  assert.equal(resolveProjectsAttentionLabelKey("Choose the verification result"), null)
  assert.equal(resolveProjectsAttentionLabelKey("constructor"), null)
})

test("the new copy exists, translated, in every Studio bundle", async () => {
  const keys = ["studio.runCard.approval.scopePreviewStart", "studio.runCard.approval.previewStartDetail",
    "studio.projects.attention.requestTerminal", "studio.projects.attention.requestFileChanges", "studio.projects.attention.requestTool",
    "studio.projects.attention.requestPreviewStart", "studio.projects.attention.requestApproval", "studio.runCard.approval.asksAgain"]
  const dir = path.join(process.cwd(), "lib/localization/bundles")
  const files = readdirSync(dir).filter((name) => name.endsWith("Studio.ts"))
  assert.ok(files.length >= 17)
  let english: Record<string, string> | null = null
  const bundles: Array<[string, Record<string, string>]> = []
  for (const file of files) {
    const module = await import(pathToFileURL(path.join(dir, file)).href) as Record<string, unknown>
    const messages = Object.values(module).find((value) => value && typeof value === "object" && "studio.runCard.approval.riskHigh" in (value as object)) as Record<string, string>
    assert.ok(messages, file)
    if (file === "enStudio.ts") english = messages
    bundles.push([file, messages])
  }
  for (const [file, messages] of bundles) for (const key of keys) {
    assert.ok(typeof messages[key] === "string" && messages[key].trim(), `${file}: ${key}`)
    if (file !== "enStudio.ts") assert.notEqual(messages[key], english![key], `${file}: ${key} is still English`)
  }
})
