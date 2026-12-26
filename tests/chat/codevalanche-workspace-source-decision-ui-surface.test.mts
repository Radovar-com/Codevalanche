import assert from "node:assert/strict"
import { AGENT_CHAT_CONTAINER_OWNERS } from "../helpers/agentChatContainerSources.mts"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"
import { readCodevalancheStudioShellSource } from "../helpers/readCodevalancheStudioShellSource.mts"
import { fileURLToPath } from "node:url"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const STUDIO_PAGE_PATH = path.join(REPO_ROOT, "app/studio/page.tsx")
const SHELL_PROPS_PATH = path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioShellProps.ts")
const CHAT_PANEL_PROPS_PATH = path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioChatPanelProps.ts")
const DIAGNOSTICS_PANEL_PATH = path.join(
  REPO_ROOT,
  "app/studio/_components/SourceDecisionDiagnosticsPanel.tsx",
)

test("Studio does not compute or thread source decision diagnostics into chat", async () => {
  const source = await fs.readFile(STUDIO_PAGE_PATH, "utf8")
  assert.match(
    source,
    /const agentLoopHistory = loopHistory\.runs\s*\.filter\(\(run\) => normalizeConversationId\(run\.conversationId\) === selectedConversationId\)\s*\.slice\(\)\s*\.reverse\(\)/,
  )
  assert.doesNotMatch(source, /buildSourceDecisionDiagnosticsEntries|sourceDecisionDiagnostics/)
  assert.doesNotMatch(source, /buildWorkspaceAgentContextReport/)

  const shell = (
    await Promise.all([Promise.resolve(readCodevalancheStudioShellSource()), fs.readFile(SHELL_PROPS_PATH, "utf8")])
  ).join("\n")
  const container = (await Promise.all(AGENT_CHAT_CONTAINER_OWNERS.map(file =>
    fs.readFile(path.join(REPO_ROOT, file), "utf8")))).join("\n")
  const chatPanel = readCodevalancheStudioChatPanelSource()
  const chatPanelProps = await fs.readFile(CHAT_PANEL_PROPS_PATH, "utf8")
  assert.match(chatPanel, /id=\{isolatedPreview\?\.formId \?\? "codevalanche-agent-composer"\}/)
  for (const [name, text] of Object.entries({ shell, container, chatPanel, chatPanelProps })) {
    assert.doesNotMatch(text, /sourceDecisionDiagnostics|SourceDecisionDiagnosticsEntry/, `${name} no longer carries the retired diagnostics prop`)
  }
  assert.doesNotMatch(chatPanel, /summarizeSourceDecisions|buildSourceDecisionDiagnosticsEntries/)
})

/**
 * S6 (N2 release readiness, 13 Oct 2026): the source-decision panel was
 * English-only internal jargon ("source-intake run(s)", "Overrides",
 * "Delegated", a prompt naming ProjectIntake and ImplementationBrief) mounted
 * in the chat transcript. No current producer writes `implementationBrief`
 * or `sourceIntake` on a run, so it only ever surfaced legacy records. It is an
 * internal diagnostic: its summary stays in the workspace readiness report with
 * the other diagnostics, and chat no longer mounts it or counts it as content.
 */
test("chat does not mount the internal source-decision diagnostics", async () => {
  const chatPanel = readCodevalancheStudioChatPanelSource()
  assert.doesNotMatch(chatPanel, /SourceDecisionDiagnosticsPanel|handleResolveActiveSourceDecisions|onResolveActiveDecisions/)
  assert.doesNotMatch(chatPanel, /sourceDecisionDiagnostics\.length > 0/, "legacy diagnostics are not visible thread content")
  await assert.rejects(fs.access(DIAGNOSTICS_PANEL_PATH), "the chat panel component is retired")
  const readiness = await fs.readFile(path.join(REPO_ROOT, "lib/codevalanche/workspace/workspaceReadiness.ts"), "utf8")
  assert.match(readiness, /summarizeSourceDecisionDiagnosticsEntries\(/, "the summary stays with the readiness diagnostics")
  assert.match(readiness, /source-intake run\(s\)/)
})
