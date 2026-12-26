import ts from "typescript"
import { CODEX_TURN_FAST_PARAMETER } from "../../../codexTurnFastContract.mts"

/**
 * Intrarea (App) a aparatului de montare al panoului real de chat (vezi `panelBundle.mts`). Starea PE CONVERSATIE e a "containerului" simulat:
 * `prompts[conv]`, `exec[conv]` (contextul staged persistat per conversatie, ca `patchActiveComposerDraft({ executionContext })`),
 * iar callback-urile asincrone scriu in conversatia ACTIVA la momentul apelului (ca `handleChangeAgentPrompt` real).
 * Expune `globalThis.__panel` pentru teste.
 */
export function panelEntrySource(options: { initialConversation?: string; initialPrompt?: string; catalogHold?: boolean; fastEfforts?: string[]; effort?: string; conversation?: unknown; goals?: boolean } = {}): string {
  const source = `
    import React, { createRef, useLayoutEffect, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { CodevalancheStudioChatPanel } from "panel";
    const modelA = { id: "codex:gpt-a", provider: "codex", source: "live-discovery", nativeFastMode: { parameterName: ${JSON.stringify(CODEX_TURN_FAST_PARAMETER.name)}, parameterValue: ${JSON.stringify(CODEX_TURN_FAST_PARAMETER.value)}, ...(${JSON.stringify(options.fastEfforts ?? null)} ? { supportedEffortsWhenEnabled: ${JSON.stringify(options.fastEfforts ?? [])}, defaultEffortWhenEnabled: ${JSON.stringify((options.fastEfforts ?? [])[0] ?? null)} } : {}) }, modelChoice: { connectionId: "account-a", driverId: "codex", modelId: "gpt-a", harnessId: "codex" } };
    const modelB = { id: "codex:gpt-b", provider: "codex", source: "live-discovery", nativeFastMode: { parameterName: ${JSON.stringify(CODEX_TURN_FAST_PARAMETER.name)}, parameterValue: ${JSON.stringify(CODEX_TURN_FAST_PARAMETER.value)} }, modelChoice: { connectionId: "account-b", driverId: "codex", modelId: "gpt-b", harnessId: "codex" } };
    // Same account as A: a model switch that keeps the command binding (D6a).
    const modelC = { id: "codex:gpt-c", provider: "codex", source: "live-discovery", modelChoice: { connectionId: "account-a", driverId: "codex", modelId: "gpt-c", harnessId: "codex" } };
    const models = { [modelA.id]: modelA, [modelB.id]: modelB, [modelC.id]: modelC };
    const commandClient = require("@/lib/desktop/codevalancheDesktopHarnessCommandsClient");
    // Catalogul comenzilor: ca raspunsul serverului pentru un harness Codex (native + ui + unsupported).
    // Production pins /review as unsupported (no native adapter); /compact is the one native entry.
    globalThis.__catalogCommands = [
      { name: "compact", description: "Compact the session", delivery: { kind: "native" }, provenance: "codex-pinned" },
      { name: "review", description: "Review changes", delivery: { kind: "unsupported", reason: "native-control-adapter-unavailable" }, provenance: "codex-pinned" },
      { name: "status", description: "Status", delivery: { kind: "unsupported", reason: "native-tui-only" }, provenance: "codex-pinned" },
      { name: "rename", description: "Rename", delivery: { kind: "ui", target: "rename" }, provenance: "codex-pinned" },
    ];
    globalThis.__catalogRequests = [];
    globalThis.fetch = ((original) => async (url, init) => {
      if (String(url).startsWith("/api/codevalanche-desktop/harness-commands") && (!init || !init.method || init.method === "GET")) {
        const record = { url: String(url), signal: init && init.signal, aborted: false, settled: false };
        globalThis.__catalogRequests.push(record);
        if (init && init.signal) init.signal.addEventListener("abort", () => { record.aborted = true; });
        if (${JSON.stringify(Boolean(options.catalogHold))}) await new Promise((resolve) => { record.release = resolve; });
        const values = Object.fromEntries(new URL(String(url), "http://127.0.0.1").searchParams);
        const identity = commandClient.codevalancheHarnessCommandIdentity(values);
        record.settled = true;
        return new Response(JSON.stringify({ schema: "codevalanche.harness-commands@2", status: "partial", harnessId: values.harnessId, connectionId: values.connectionId,
          identity, commands: globalThis.__catalogCommands, observedAt: new Date().toISOString(), limitations: [], provenance: { kind: "codex-pinned", source: "hunt-fixture" } }));
      }
      return original(url, init);
    })(globalThis.fetch.bind(globalThis));
    const state = {
      conv: ${JSON.stringify(options.initialConversation ?? "draft")},
      prompts: { draft: ${JSON.stringify(options.initialPrompt ?? "")}, "conv-B": "", "conv-C": "" },
      exec: {},
      modelId: modelA.id,
      effort: ${JSON.stringify(options.effort ?? "medium")},
      running: false,
      modelsStatus: "ready",
      runs: [],
      errors: [],
      execWrites: [],
      goals: [],
      goalReply: { ok: true },
      // QSV-04: what the UI-command adapters did. Kept apart from read() so existing deepEquals on it are untouched.
      ui: { settings: [], copies: [], copyResult: true, hostRequests: [] },
    };
    window.addEventListener("codevalanche-studio-open-settings", (event) => { state.ui.settings.push(event.detail && event.detail.section ? event.detail.section : null); });
    // Conversatia ACTIVA ca in container: se schimba la COMMIT (activeConversationKeyRef), nu cand cere testul.
    const committed = { conv: state.conv };
    let rerender = () => {};
    function App() {
      const [, force] = useState(0);
      rerender = () => force((n) => n + 1);
      useLayoutEffect(() => { committed.conv = state.conv; });
      const chatInputRef = React.useRef(null);
      const workspace = { id: "ws", name: "Workspace", rootDir: "C:/repo", gitInitialized: false };
      const model = models[state.modelId];
      const nativePermission = { contractId: "codex", value: "test-profile", native: { permissions: "test-profile" } };
      return React.createElement(React.Fragment, null, React.createElement("div", { "data-testid": "conv-marker", "data-conv": state.conv, hidden: true }), React.createElement(CodevalancheStudioChatPanel, {
        selectedWorkspace: workspace, workspaces: [workspace], conversationId: state.conv, intakeReport: null, conversation: ${JSON.stringify(options.conversation ?? null)},
        agentLoopHistory: [], sourceDecisionDiagnostics: [], activityLedger: null, latestRun: null, runPlan: {}, showInitialBrief: false,
        pendingPrompt: null, pendingPromptCreatedAt: null, pendingPromptAttachments: [], queuedPrompts: [],
        localEntries: [], workspaceRevisionNotice: null, chatModelNotices: [], desktopAgentProjection: null, desktopAgentRunHistory: [], usageLimitWarning: null,
        onDismissUsageLimitWarning() {}, providerUsageLimitFlags: {}, activeGoal: null, conversationGoals: [], goalListVisible: false,
        goalNowMs: 0, goalActionPending: null, onCancelDesktopAgentRun() {}, onRecoverDesktopAgentRun() {}, onSubmitDesktopAgentUserQuestion() {},
        onApproveDesktopAgentApproval() {}, onDenyDesktopAgentApproval() {}, onPauseActiveGoal() {}, async onCompleteActiveGoal() { return true; },
        onResumeActiveGoal() {}, onStopActiveGoal() {}, desktopAgentRevertState: null, runningStatusLabel: "", runningMode: "write",
        runningElapsedMs: 0, latestReviewCompare: null, runningReviewCompare: null, copiedChatMessageId: null,
        collapsedChangedFilesByMessageId: {}, showScrollToBottom: false, chatScrollRef: createRef(), anchorSpacerRef: createRef(), chatInputRef,
        agentPrompt: state.prompts[state.conv] ?? "", composerReferences: [], onChangeComposerReferences() {}, pendingAttachments: [], isSubmittingPrompt: false,
        isRunningAgent: state.running, chatModelPickerAnchor: null, chatModelPickerRef: createRef(),
        chatModelsStatus: state.modelsStatus, availableChatModelIntelligenceSet: new Set(["low", "medium", "high"]), chatModelFallbackNote: "",
        chatModelPickerOpen: false, orderedChatModelOptions: Object.values(models), selectedChatModel: model, nativePermission, nativePermissionPolicyReady: true,
        onSelectNativePermission() {}, selectedChatModelId: state.modelId, selectedChatModelIntelligence: state.effort, selectedChatModelIntelligenceLabel: state.effort,
        selectedChatModelShortLabel: state.modelId, selectedChatModelTriggerShortLabel: state.modelId, chatModelTriggerLabel: state.modelId, chatModelTriggerTitle: state.modelId,
        chatModelPickerView: "root", desktopModeEnabled: true, onScroll() {}, onScrollToBottom() {}, onReviewRunningChanges() {},
        composerExecutionContext: state.exec[state.conv],
        // Containerul: patchActiveComposerDraft({ executionContext }) pe conversatia activa LA MOMENTUL APELULUI.
        onChangeComposerExecutionContext(ctx) { state.exec[committed.conv] = ctx; state.execWrites.push({ conv: committed.conv, ctx }); },
        onRunAgentLoop(event, submission, context) {
          event.preventDefault();
          state.runs.push({ conv: state.conv, prompt: chatInputRef.current ? chatInputRef.current.value : state.prompts[state.conv], context: context && context.executionContext, fast: submission ? submission.parameter : null });
        },
        onComposerValidationError(message) { state.errors.push(message); }, onQueueAgentPrompt() {}, onRemoveQueuedPrompt() {}, onMoveQueuedPrompt() {}, onMakeQueuedPromptNext() {},
        onEditQueuedPrompt() {}, onClearQueuedPrompts() {},
        onRefreshWorkspaceRevisionNotice() {}, onDismissWorkspaceRevisionNotice() {},
        onChangeAgentPrompt(value) { state.prompts[committed.conv] = value; rerender(); },
        onRecoverRejectedComposerText: (text) => text,
        // The goal the composer asks for; the test answers it (goalReply).
        ...(${JSON.stringify(Boolean(options.goals))} ? { async onSetConversationGoal(objective) { state.goals.push(objective); return state.goalReply; } } : {}),
        onAddAttachmentFiles(files, options) { (globalThis.__attached = globalThis.__attached || []).push({ conv: state.conv, files: Array.from(files).map((f) => ({ name: f.name, size: f.size })) }); },
        onRemoveAttachment() {}, onDismissAttachmentFeedback() {}, onCopyChatMessage(id, body) { state.ui.copies.push({ id, body }); return state.ui.copyResult; }, onBranchChatMessage() {}, onToggleChangedFiles() {},
        onUndoChangedFiles() {}, onReviewFileDecision() {}, onReviewHunkDecision() {}, onApplyHunkChoices() {}, onReviewHunkComment() {},
        onReviewHunkCommentEdit() {}, onReviewHunkCommentDelete() {}, aiReviewDecisions: {}, aiReviewComments: {},
        isPendingInitialStartNow: () => false,
        onStopAgentRun() {},
        onSetChatModelPickerOpen() {}, onSelectChatModelIntelligence(level) { state.effort = level; rerender(); }, onSelectChatModelWithIntelligence() {}, onSelectChatModelId(id) { state.modelId = id; rerender(); },
        onSetChatModelPickerView() {}, onCreateConversationInWorkspace() {},
      }));
    }
    createRoot(document.getElementById("root")).render(React.createElement(App));
    globalThis.__panel = {
      switchTo(conv) { state.conv = conv; rerender(); },
      selectModel(id) { state.modelId = id; rerender(); },
      setModelsStatus(value) { state.modelsStatus = value; rerender(); },
      offerModel(row) { models[row.id] = row; rerender(); },
      setRunning(value) { state.running = value; rerender(); },
      read() { return { effort: state.effort, conv: state.conv, prompts: { ...state.prompts }, exec: JSON.parse(JSON.stringify(state.exec)), runs: JSON.parse(JSON.stringify(state.runs)), errors: [...state.errors], execWrites: JSON.parse(JSON.stringify(state.execWrites)) }; },
      readGoals() { return [...state.goals]; },
      setGoalReply(value) { state.goalReply = value; },
      readUi() { return JSON.parse(JSON.stringify(state.ui)); },
      setCopyResult(value) { state.ui.copyResult = value; },
      catalogRequests() { return globalThis.__catalogRequests.map((r) => ({ url: r.url, aborted: r.aborted, settled: r.settled })); },
      releaseCatalog(index) { const r = globalThis.__catalogRequests[index]; if (r && r.release) r.release(); },
    };
  `
  return ts.transpileModule(source, {
    compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: "panel-entry.ts",
  }).outputText
}
