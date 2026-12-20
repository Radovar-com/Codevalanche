import React, { createRef, Profiler, useState } from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { TooltipProvider } from "@/components/ui/tooltip"
import { CodevalancheStudioChatPanel } from "@/app/studio/_components/CodevalancheStudioChatPanel"

const g = globalThis as any
const workspace = { id: "workspace-perf", name: "Fixture", rootDir: "/fixture", createdAt: "2026-10-01T00:00:00Z", gitInitialized: false }
const none = { changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [] }
const entries = Array.from({ length: g.__config.messages - 1 }, (_, index) => ({
  ...none, id: "message-" + index, kind: index % 2 ? "agent" : "user", title: index % 2 ? "Assistant" : "You",
  body: "Message " + index + ": A preserved message with **formatting**, details and a code reference.",
  createdAt: new Date(Date.UTC(2026, 9, 1) + index * 1000).toISOString(), relatedId: null, status: "success",
}))
const model = { id: "codex:gpt-fixture", label: "Fixture", provider: "codex", source: "live-discovery", modelChoice: { connectionId: "fixture-account", driverId: "codex", modelId: "gpt-fixture", harnessId: "codex" } }
const noop = () => {}
const base: any = {
  selectedWorkspace: workspace, workspaces: [workspace], conversationId: "conversation-perf", intakeReport: null,
  conversation: { id: "conversation-perf", workspaceId: workspace.id, entries }, agentLoopHistory: [], sourceDecisionDiagnostics: [],
  activityLedger: null, latestRun: null, runPlan: { planId: null, summary: "", steps: [] }, showInitialBrief: false,
  pendingPrompt: null, pendingPromptCreatedAt: null, pendingPromptAttachments: [], queuedPrompts: [],
  contextOccupancySnapshot: null, workspaceRevisionNotice: null, chatModelNotices: [], desktopAgentProjection: null,
  desktopAgentRunHistory: [], usageLimitWarning: null, onDismissUsageLimitWarning: noop, providerUsageLimitFlags: {},
  activeGoal: null, conversationGoals: [], goalListVisible: false, goalNowMs: 0, goalActionPending: null,
  onCancelDesktopAgentRun: noop, onRecoverDesktopAgentRun: noop, onSubmitDesktopAgentUserQuestion: noop,
  onApproveDesktopAgentApproval: noop, onDenyDesktopAgentApproval: noop, onPauseActiveGoal: noop, onCompleteActiveGoal: noop,
  onResumeActiveGoal: noop, onStopActiveGoal: noop, desktopAgentRevertState: null, runningStatusLabel: "Working", runningMode: "write",
  runningElapsedMs: 0, latestReviewCompare: null, latestReviewRunId: null, runningReviewCompare: null, copiedChatMessageId: null,
  collapsedChangedFilesByMessageId: {}, showScrollToBottom: false, chatScrollRef: createRef(), anchorSpacerRef: createRef(), chatInputRef: createRef(),
  agentPrompt: "", composerReferences: [], onChangeComposerReferences: noop, pendingAttachments: [], isSubmittingPrompt: false,
  isRunningAgent: true, skillSelection: null, onChangeSkillSelection: noop, aiContextInspectorOpen: false, aiContextInspectorLoading: false,
  aiContextInspectorError: null, aiContextInspectorView: {}, aiContextDecisions: {}, chatModelPickerAnchor: null, chatModelPickerRef: createRef(),
  chatModelsStatus: "ready", availableChatModelIntelligenceSet: new Set(["low", "medium", "high"]), chatModelFallbackNote: "",
  chatModelPickerOpen: false, orderedChatModelOptions: [model], selectedChatModel: model,
  nativePermission: { contractId: "codex", value: "fixture-profile", native: { permissions: "fixture-profile" } }, nativePermissionPolicyReady: true,
  onSelectNativePermission: noop, selectedChatModelId: model.id, selectedChatModelIntelligence: "medium", selectedChatModelIntelligenceLabel: "Medium",
  selectedChatModelShortLabel: "Fixture", selectedChatModelTriggerShortLabel: "Fixture", chatModelTriggerLabel: "Fixture", chatModelTriggerTitle: "Fixture",
  chatModelPickerView: "root", desktopModeEnabled: true, onScroll: noop, onScrollToBottom: noop, onReviewRunningChanges: noop,
  onRunAgentLoop: noop, onComposerValidationError: noop, onQueueAgentPrompt: noop, onRemoveQueuedPrompt: noop, onMoveQueuedPrompt: noop, onMakeQueuedPromptNext: noop,
  onEditQueuedPrompt: noop, onClearQueuedPrompts: noop, onRefreshWorkspaceRevisionNotice: noop, onDismissWorkspaceRevisionNotice: noop,
  onChangeAgentPrompt: noop, onRecoverRejectedComposerText: noop, onAddAttachmentFiles: noop, onRemoveAttachment: noop, onDismissAttachmentFeedback: noop,
  onOpenAiContextInspector: noop, onCloseAiContextInspector: noop, onRefreshAiContextInspector: noop, onSetAiContextDecision: noop,
  onCopyChatMessage: noop, onBranchChatMessage: noop, onToggleChangedFiles: noop, onUndoChangedFiles: noop, onReviewFileDecision: noop,
  onReviewHunkDecision: noop, onApplyHunkChoices: noop, onReviewHunkComment: noop, onReviewHunkCommentEdit: noop, onReviewHunkCommentDelete: noop,
  aiReviewDecisions: {}, aiReviewComments: {}, onStopAgentRun: noop, onSetChatModelPickerOpen: noop, onSelectChatModelIntelligence: noop,
  onSelectChatModelWithIntelligence: noop, onSelectChatModelId: noop, onSetChatModelPickerView: noop, onCreateConversationInWorkspace: noop,
  followUpCapability: null, followUpSteers: [], followUpHarnessLabel: "Codex", nativePermissionCatalog: null,
  nativePermissionDiscoveryStatus: "ready", nativePermissionVocabulary: null, nativePermissionPreferredProfileId: null, onRetryNativePermissionDiscovery: noop,
}
function App() {
  const [body, setBody] = useState("Live answer.")
  const [draft, setDraft] = useState("")
  const [copied, setCopied] = useState<string | null>(null)
  const [callbackRevision, setCallbackRevision] = useState(0)
  g.__driver = { delta(index: number) { flushSync(() => setBody(value => value + " delta " + index)) },
    revise(index: number) { flushSync(() => setCallbackRevision(index)) } }
  return <TooltipProvider><Profiler id="whole-chat" onRender={(id, phase, actualDuration, baseDuration, startTime, commitTime) => {
    if (g.__count) g.__stats.profiles.push({ id, phase, actualDuration, baseDuration, startTime, commitTime })
  }}><CodevalancheStudioChatPanel {...base} agentPrompt={draft} onChangeAgentPrompt={setDraft}
    copiedChatMessageId={copied} onCopyChatMessage={(id: string) => { setCopied(id); g.__copied = [id, callbackRevision] }}
    localEntries={[{ id: "live-answer", role: "assistant", title: "Assistant", body, createdAt: "2026-10-25T00:00:00Z", modelId: model.id, status: "responding" }]} /></Profiler></TooltipProvider>
}
g.__root = createRoot(document.getElementById("root")!)
flushSync(() => g.__root.render(<App />))
