import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { readCodevalancheStudioShellSource } from "./helpers/readCodevalancheStudioShellSource.mts"
import { readCodevalancheStudioChatPanelSource } from "./helpers/readCodevalancheStudioChatPanelSource.mts"
import { readCodevalancheStudioSidebarSource } from "./helpers/readCodevalancheStudioSidebarSource.mts"

import { formatCodevalancheAgentUserFacingError } from "../lib/agent/codevalancheAgentErrorPresentation.ts"
import type { CodevalancheModelChoice } from "../lib/ai/codevalancheProviderContracts.ts"
import {
  createCodevalancheStudioNewChatRequestedHandler,
  type CodevalancheStudioNewChatDraftSnapshot,
} from "../app/studio/_components/codevalancheStudioNewChatEvent.ts"

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(TEST_DIR, "..")

async function readRepoFile(relativePath: string) {
  return readFile(path.join(REPO_ROOT, relativePath), "utf8")
}

test("Codevalanche Studio new chat persists the latest provider instance for an unchanged model id", () => {
  const modelOptions = {
    responseFormat: "text",
    transport: { protocol: "responses-v1" },
  } as const
  const modelChoiceA: CodevalancheModelChoice = {
    connectionId: "provider-instance-a" as CodevalancheModelChoice["connectionId"],
    driverId: "openai" as CodevalancheModelChoice["driverId"],
    modelId: "gpt-5.4",
    options: modelOptions,
  }
  const modelChoiceB: CodevalancheModelChoice = {
    connectionId: "provider-instance-b" as CodevalancheModelChoice["connectionId"],
    driverId: "openai" as CodevalancheModelChoice["driverId"],
    modelId: "gpt-5.4",
    options: modelOptions,
  }
  let latestSnapshot: CodevalancheStudioNewChatDraftSnapshot = {
    workspaceId: "workspace-shared",
    storageSubject: { tenantId: "tenant-a", userId: "user-a" },
    workspaceRevision: "revision-a",
    modelId: "openai:gpt-5.4",
    modelChoice: modelChoiceA,
    reasoningEffort: null,
  }
  const persisted: CodevalancheStudioNewChatDraftSnapshot[] = []
  const handleNewChatRequested = createCodevalancheStudioNewChatRequestedHandler({
    readLatestSnapshot: () => latestSnapshot,
    persistLatestSnapshot: (snapshot) => persisted.push(snapshot),
  })

  latestSnapshot = {
    ...latestSnapshot,
    storageSubject: { tenantId: "tenant-a", userId: "user-b" },
    workspaceRevision: "revision-b",
    modelChoice: modelChoiceB,
  }
  handleNewChatRequested({
    detail: { workspaceId: "workspace-shared" },
  } as unknown as Event)

  assert.equal(persisted.length, 1)
  assert.equal(persisted[0], latestSnapshot, "the listener must pass the atomic latest snapshot unchanged")
  assert.deepEqual(persisted[0]?.modelChoice, modelChoiceB)
  assert.deepEqual(persisted[0]?.storageSubject, latestSnapshot.storageSubject)
  assert.equal(persisted[0]?.reasoningEffort, null)
  assert.equal(JSON.stringify(persisted).includes(modelChoiceA.connectionId), false)

  handleNewChatRequested({
    detail: { workspaceId: "workspace-other" },
  } as unknown as Event)
  assert.equal(persisted.length, 1, "a different workspace must not persist a draft")
})

test("Codevalanche Studio new chat clears draft attachments before routing", async () => {
  const shellSource = readCodevalancheStudioShellSource()
  const shellActionsSource = await readRepoFile("app/studio/_components/codevalancheStudioShellActions.ts")
  const sidebarSource = readCodevalancheStudioSidebarSource()
  const chatPanelSource = readCodevalancheStudioChatPanelSource()
  const modelControlsSource = await readRepoFile("app/studio/_components/CodevalancheStudioComposerModelControls.tsx")
  const projectContextSource = await readRepoFile("app/studio/_components/useCodevalancheComposerProjectContext.ts")
  const projectContextPickerSource = await readRepoFile("app/studio/_components/CodevalancheStudioChatProjectContextPicker.tsx")
  const containerSource = await readRepoFile("app/studio/_components/containers/useAgentChatDictationOwner.ts")
  const conversationActionsSource = await readRepoFile("app/studio/_components/containers/agentChatConversationActions.ts")
  const eventSource = await readRepoFile("app/studio/_components/codevalancheStudioNewChatEvent.ts")
  const draftContinuitySource = await readRepoFile("app/studio/_components/containers/studioComposerDraftContinuityActions.ts")
  const manualOrderSource = await readRepoFile("app/studio/_components/useCodevalancheStudioSidebarManualOrder.ts")

  // f5a6baf35 (R09): a fresh task clears the draft through the continuity
  // layer, which clears the stored draft AND its durable copy at once,
  // unless the previous New task had to leave its words there for this one.
  assert.match(
    draftContinuitySource,
    /export function clearStudioComposerDraftState\(subject: StudioComposerDraftStorageSubject, workspaceId: string, conversationId: string\) \{\s*if \(readStoredComposerRunDraftState\(subject, workspaceId, conversationId, ""\)\?\.draft\.leftBehind\) return\s*clearStoredComposerRunDraftState\(subject, workspaceId, conversationId\)\s*saveStudioWorkspaceComposerDraft\(\{ workspaceId, conversationId, draft: null, debounceMs: 0 \}\)/,
  )
  assert.match(
    shellActionsSource,
    /clearStudioComposerDraftState\(input\.composerDraftStorageSubject, workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID\)\s*dispatchCodevalancheStudioNewChatRequested\(workspaceId\)\s*router\.push\(/,
  )
  assert.match(shellSource, /case "new-chat":\s*shellActions\.startNewConversation\(\)/)
  assert.match(shellSource, /key=\{selectedWorkspace\.id\}/)
  assert.match(
    sidebarSource,
    /clearStudioComposerDraftState\(\s*composerDraftStorageSubject,\s*workspaceId,\s*DRAFT_WORKSPACE_CONVERSATION_ID,\s*\)/,
  )
  assert.match(sidebarSource, /dispatchCodevalancheStudioNewChatRequested\(workspaceId\)/)
  assert.match(sidebarSource, /codevalanche-studio-conversation-sidebar[\s\S]{0,200}\[-webkit-app-region:no-drag\]/)
  assert.match(sidebarSource, /onNavigateWorkspace\?\.\(\{[\s\S]{0,220}conversationId: DRAFT_WORKSPACE_CONVERSATION_ID/)
  // e2fa61d00 (1 Nov 2026, project containers): a project row no longer carries its own landing href;
  // opening a project resolves the landing in navigateToProjectLanding (last task, else the draft).
  assert.match(sidebarSource, /async function navigateToProjectLanding[\s\S]{0,1200}const landing = resolveCodevalancheStudioProjectLanding\(knownConversations\)/)
  assert.match(sidebarSource, /const conversationId = landing\?\.id \|\| DRAFT_WORKSPACE_CONVERSATION_ID/)
  // The project "+" draft carries projectScoped=1 so the composer hides the
  // project selector (selector belongs only to top-level "New chat").
  assert.match(sidebarSource, /const newConversationHref = `\$\{buildStudioConversationHref\(workspace\.id, DRAFT_WORKSPACE_CONVERSATION_ID\)\}&projectScoped=1`/)
  assert.match(sidebarSource, /async function navigateToProjectLanding[\s\S]{0,1500}router\.push\(href\)/)
  // A whole-row drag must not navigate on pointer-down. A normal click still
  // resolves the project landing, while the gesture owner swallows drag clicks.
  assert.match(sidebarSource, /function handleProjectClick[\s\S]{0,900}navigateToProjectLanding\(workspaceId\)/)
  assert.match(sidebarSource, /manualOrder\.projectPointerProps\(workspace\.id\)/)
  assert.match(manualOrderSource, /onPointerDownCapture:[^\n]*pointerDown\(event, target\)/)
  assert.match(manualOrderSource, /onClickCapture:[\s\S]{0,350}swallowClickRef\.current[\s\S]{0,250}event\.preventDefault\(\)[\s\S]{0,100}event\.stopPropagation\(\)/)
  assert.match(sidebarSource, /function handleCreateConversationPointerDown[\s\S]{0,2500}router\.push\(href\)/)
  assert.match(sidebarSource, /newConversationPointerActivationRef = useRef<string \| null>\(null\)/)
  assert.match(sidebarSource, /function handleProjectClick[\s\S]{0,220}workspaceId === selectedWorkspace\.id[\s\S]{0,90}toggleProject\(workspaceId\)/)
  assert.match(sidebarSource, /if \(newConversationPointerActivationRef\.current === workspaceId\)[\s\S]{0,180}newConversationPointerActivationRef\.current = null[\s\S]{0,120}return/)
  assert.match(sidebarSource, /newConversationPointerActivationRef\.current = workspaceId[\s\S]{0,1800}dispatchCodevalancheStudioNewChatRequested\(workspaceId\)/)
  assert.doesNotMatch(sidebarSource, /window\.location\.assign\(href\)/)
  assert.doesNotMatch(sidebarSource, /handleProjectMouseDown/)
  assert.doesNotMatch(sidebarSource, /handleCreateConversationMouseDown/)
  assert.doesNotMatch(sidebarSource, /group-focus-within\/project-row:bg-\[var\(--ui-bg-surface-hover\)\]/)
  assert.doesNotMatch(sidebarSource, /font-(?:semibold|normal) hover:bg-\[var\(--ui-bg-surface-hover\)\]/)
  assert.match(sidebarSource, /input\.onOpenProject\?\.\(workspaceId\)/)
  assert.match(
    await readRepoFile("app/studio/_components/CodevalancheStudioConversationSidebar.tsx"),
    /onOpenProject: \(workspaceId: string\) => \{ revealProject\(workspaceId\); void navigateToProjectLanding\(workspaceId\) \}/,
  )
  assert.match(sidebarSource, /href=\{newConversationHref\}/)
  assert.match(sidebarSource, /handleCreateConversationLinkClick\(event, workspace\.id\)/)
  // Lot G — G1 (UI-14): the switch is a status now, not the red error line.
  assert.match(projectContextSource, /setProjectSwitch\(\{ workspaceId, name: input\.workspaces\.find\(/)
  assert.match(chatPanelSource, /input\.onCreateConversationInWorkspace\(workspaceId\)/)
  assert.match(projectContextSource, /router\.push\(`\/studio\?workspaceId=\$\{encodeURIComponent\(workspaceId\)\}&conversationId=\$\{encodeURIComponent\(DRAFT_WORKSPACE_CONVERSATION_ID\)\}`\)/)
  assert.match(projectContextSource, /function selectDraftConversationWorkspace\(\s*workspaceId: string/)
  assert.match(chatPanelSource, /data-codevalanche-workspace-switch-id/)
  assert.match(chatPanelSource, /document\.addEventListener\("pointerdown", handleWorkspaceSwitchPointerDown, \{ capture: true \}\)/)
  assert.match(projectContextPickerSource, /aria-label=\{studioT\("studio\.core\.projectContext"\)\}/)
  assert.match(chatPanelSource, /function selectComposerWorkspace\(workspaceId: string\)/)
  // 1.1.36: the project picker is built as a value above the composer view's return, so the source
  // reader (which inlines only the return) no longer carries it; read the composer view itself.
  assert.match(await readRepoFile("app/studio/_components/CodevalancheStudioChatComposerView.tsx"), /onSelectWorkspace=\{selectComposerWorkspace\}/)
  assert.match(modelControlsSource, /<ContextWindowMeter\b/)
  assert.doesNotMatch(chatPanelSource, /<UsageIndicator\b/)
  assert.match(containerSource, /CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT/)
  assert.match(containerSource, /createCodevalancheStudioNewChatRequestedHandler/)
  assert.match(
    containerSource,
    /useLayoutEffect\(\(\) => \{\s*latestNewChatDraftSnapshotRef\.current = newChatDraftSnapshot\s*\}\)/,
    "the mounted listener snapshot must be published only after React commits the render",
  )
  assert.doesNotMatch(
    containerSource,
    /const latestNewChatDraftSnapshotRef = useRef\(newChatDraftSnapshot\)\s*latestNewChatDraftSnapshotRef\.current = newChatDraftSnapshot/,
    "render must not publish a speculative new-chat snapshot",
  )
  assert.match(eventSource, /readCodevalancheStudioNewChatRequestedWorkspaceId/)
  // The New task slice itself is emptied (words, files, fresh batch), not the
  // conversation on screen (owner, 17 Oct 2026: a sent paste came back there).
  assert.match(
    containerSource,
    /const draftConversationKey = buildAgentChatDraftConversationKey\(snapshot\.workspaceId\)\s*for \(const action of buildAgentChatDraftConversationComposerResetActions\(\{ attachmentBatchId \}\)\) \{\s*dispatchChatActionForConversation\(draftConversationKey, action\)/,
  )
  assert.match(
    containerSource,
    // Connections: the slice is written as a run draft (it may carry an Automatic run choice), empty
    // unless FN's "continue in a new chat" hands it a summary draft.
    /openNextNewTaskRef\.current\(draftConversationKey, buildStudioChatComposerRunDraft\(\{\s*body: summaryDraft \?\? left\?\.body \?\? "",\s*attachments: leftFiles,\s*attachmentBatchId,/,
  )
  assert.match(conversationActionsSource, /dispatchCodevalancheStudioNewChatRequested\(workspaceId, summaryDraft\)[\s\S]{0,160}router\.push\(href\)/)
  assert.doesNotMatch(containerSource + conversationActionsSource, /window\.location\.assign\(href\)/)
  // The standalone conversation context picker has been merged into the chat
  // panel as a dropdown menu. Selection routes through selectComposerWorkspace
  // (which, for a new-chat draft, defers to selectDraftConversationWorkspace)
  // plus a capture-phase pointerdown listener keyed off the workspace data
  // attribute — there is no separate click handler and no button/detail gating.
  assert.match(chatPanelSource, /function selectComposerWorkspace\(workspaceId: string\)/)
  assert.match(chatPanelSource, /function handleWorkspaceSwitchPointerDown[\s\S]{0,500}selectDraftConversationWorkspace\(workspaceId\)/)
  assert.doesNotMatch(chatPanelSource, /function handleWorkspaceSwitchPointerDown[\s\S]{0,500}event\.button/)
  assert.doesNotMatch(chatPanelSource, /handleWorkspaceClick/)
  assert.match(projectContextPickerSource, /role="menuitemradio"/)
  assert.match(projectContextPickerSource, /aria-checked=\{selected\}/)
  assert.match(eventSource, /CustomEvent<CodevalancheStudioNewChatRequestedDetail>/)
})

test("local empty stream errors are shown as user-facing local model failures", () => {
  const message = formatCodevalancheAgentUserFacingError("Local AI stream ended without content")

  assert.match(message, /local model/i)
  assert.match(message, /without returning a message/i)
  assert.doesNotMatch(message, /Local AI stream ended without content/)
})
