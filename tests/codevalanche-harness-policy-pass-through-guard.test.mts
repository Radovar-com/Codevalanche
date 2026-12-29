import assert from "node:assert/strict"
import { access, readFile } from "node:fs/promises"
import test from "node:test"

import {
  normalizeCodevalancheStudioHarnessSlashCommands,
} from "../app/studio/_components/codevalancheStudioSlashCommands.ts"
import { selectAgentChatRunRoute } from
  "../app/studio/_components/containers/agentChatRunRouteSelection.ts"
import { buildCompanionRunStartBody, buildCompanionExternalAgentInputBody } from "../desktop/bridge/policy.mjs"

const root = new URL("../", import.meta.url)
const source = (path: string) => readFile(new URL(path, root), "utf8")
const absent = (path: string) => assert.rejects(access(new URL(path, root)))
test("slash commands are harness declarations for display only and are never gated", async () => {
  const none = normalizeCodevalancheStudioHarnessSlashCommands(undefined)
  assert.deepEqual(none, [])
  const declared = normalizeCodevalancheStudioHarnessSlashCommands([
    { name: "review", description: "Review the current change" },
    { name: "/review", description: "duplicate" },
    { name: "invalid command" },
  ])
  assert.deepEqual(declared.map((command) => command.label), ["/review"])
  const caseSensitive = normalizeCodevalancheStudioHarnessSlashCommands([{ name: "Review.Native" }])
  assert.deepEqual(caseSensitive.map((command) => command.label), ["/Review.Native"])

  // THE GUARD: no app-side validator decides which commands a harness has. A
  // harness that reads typed slash text receives it; Codex's refusal comes from
  // its own command list, like its TUI (R3 FB1), never from a menu check here.
  const [commands, panel] = await Promise.all([
    source("app/studio/_components/codevalancheStudioSlashCommands.ts"),
    source("app/studio/_components/CodevalancheStudioChatPanel.tsx"),
  ])
  assert.doesNotMatch(commands, /is not declared by the selected harness/u)
  assert.doesNotMatch(panel, /validateCodevalancheStudioHarnessSlashInvocation/u)
  assert.doesNotMatch(panel, /slashError/u)
})

test("execution requires an exact binding and never substitutes another model or harness", () => {
  const common = {
    mode: "write" as const,
    submittedPrompt: "ship it",
    submittedModelId: "codex:gpt-5.6",
    attachmentCount: 0,
    selectedLocalModelIsRunnable: false,
    hasDesktopModelWorkspaceRoot: true,
    desktopModeEnabled: true,
    hasDesktopModeWorkspaceRoot: true,
  }
  assert.equal(selectAgentChatRunRoute({ ...common, hasExactModelChoice: false }).kind, "blocked")
  assert.deepEqual(selectAgentChatRunRoute({ ...common, hasExactModelChoice: true }), { kind: "desktop-protocol" })
})
test("native reasoning and skills stay opaque and exact", async () => {
  // That the engine hands the level on letter for letter is proven in native_plans_owner.rs ("Future-Effort").
  const [policy, panel] = await Promise.all([
    source("app/studio/_components/codevalancheChatModelPolicy.ts"),
    source("app/studio/_components/CodevalancheStudioChatPanel.tsx"),
  ])
  assert.match(policy, /ChatModelIntelligenceLevel = string/u)
  assert.doesNotMatch(panel, /activeSkillCatalog\.skills[\s\S]{0,160}harnessDeclaredSlashCommands/u)
})

test("context, semantic events, and attachment delivery are evidence based", async () => {
  const [context, semantic, timeline] = await Promise.all([
    source("app/studio/_components/contextWindowUsage.ts"),
    source("lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts"),
    source("app/studio/_components/CodevalancheStudioChatTimeline.tsx"),
  ])
  assert.doesNotMatch(context, /chars_per_token|catalog_fallback|estimatedTokens/u)
  assert.match(semantic, /unknown/u)
  assert.match(semantic, /raw/u)
  assert.doesNotMatch(timeline, /Edit message|Retry message|AiUsageChip/u)
})
