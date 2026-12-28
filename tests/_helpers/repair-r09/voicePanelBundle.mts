// VERIFY-L2 / H-L2-03 — aparat FIDEL: panoul REAL de chat (CodevalancheStudioChatPanel + compozitor + randul editorului + actiunile de
// trimitere reale: handleComposerFormSubmit -> voiceFinishRef -> finishCodevalancheVoiceRecordingThenSubmit -> form.requestSubmit())
// + recorderul REAL de dictare (CodevalancheComposerVoiceRecorder, cu trimitatorul de cadre, VAD si encoderul WAV reale).
// Pornesc din aparatul benzii (tests/hunt/L2/_harness/panelBundle.mts, doar citit) si inlocuiesc doar ce acel aparat golea:
//   - "./CodevalancheComposerVoiceRecorder" (era gol) -> recorderul REAL + graful lui (stub-uri ca in recorderBundle.mts: captura, dialogul de instalare, localizarea, meniul);
//   - "./CodevalancheComposerVoiceMode" (era gol) -> ramura idle reala (`<>{idle}</>`, CodevalancheComposerVoiceMode.tsx:278-283);
//   - "./useCodevalancheComposerVoiceDictation" -> motor local + transcriptor controlat de test.
import fs from "node:fs/promises"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

import ts from "typescript"

import { buildPanelBundle } from "./L2/_harness/panelBundle.mts"
import { codevalancheNativeButtonModuleMap } from "../codevalancheNativeButtonModuleMap.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../helpers/localizedTexts.mts"

const ROOT = process.cwd()
const RECORDER = "app/studio/_components/CodevalancheComposerVoiceRecorder.tsx"

const STUBBED_FILES: Record<string, string> = {
  "lib/localization/codevalancheStudioLocalization": `
    const messages = ${JSON.stringify(CODEVALANCHE_STUDIO_MESSAGES_EN)};
    exports.translateCodevalancheStudio = (key, values) => {
      const message = messages[key];
      if (typeof message !== "string") return key;
      return message.replace(/\\{([a-zA-Z]+)\\}/g, (_, name) => values && name in values ? String(values[name]) : "{" + name + "}");
    };
  `,
  "app/studio/_components/codevalancheComposerVoiceCapture": `
    class CodevalancheVoiceCaptureFailure extends Error { constructor(reason, message) { super(message); this.reason = reason; } }
    exports.CodevalancheVoiceCaptureFailure = CodevalancheVoiceCaptureFailure;
    exports.startCodevalancheVoiceCapture = async () => {
      globalThis.__captures = (globalThis.__captures || 0) + 1;
      if(globalThis.__holdCapture) await new Promise(resolve=>{globalThis.__releaseCapture=resolve});
      return ({
      sampleRate: 16000,
      stop: async () => globalThis.__nextFrames || [],
      cancel() { globalThis.__cancellations = (globalThis.__cancellations || 0) + 1; },
    }); };
  `,
  // The engines' names in the reader's language have their own tests; the catalog's own words are enough here.
  "lib/localization/codevalancheVoiceVariantCopy": `exports.localizeCodevalancheVoiceVariant = (variant) => variant;`,
  "app/studio/_components/CodevalancheComposerVoiceInstallDialog": `exports.CodevalancheComposerVoiceInstallDialog = () => null;`,
  "app/studio/_components/containers/codevalancheStudioUiStateOverride": `exports.useCodevalancheStudioUiStateOverride = () => null;`,
  // Meniul microfonului si setarile lui au testele lor (codevalanche-voice-mic-menu*).
  "app/studio/_components/useCodevalancheComposerVoiceMenuState": `exports.useCodevalancheComposerVoiceMenuState = () => ({ voice: {} });`,
  "app/studio/_components/CodevalancheComposerVoiceMenu": `exports.CodevalancheComposerVoiceMenu = () => null;`,
}
const DROPDOWN = `
  const React = require("react");
  exports.DropdownMenu = (props) => React.createElement("div", { "data-menu": "" }, props.children);
  exports.DropdownMenuTrigger = (props) => props.children;
  exports.DropdownMenuContent = (props) => React.createElement("div", { role: "menu" }, props.children);
  exports.DropdownMenuItem = (props) => React.createElement("button", { type: "button", role: "menuitem", "data-testid": props["data-testid"], disabled: props.disabled === true, onClick: (event) => props.onSelect && props.onSelect(event) }, props.children);
  exports.DropdownMenuSeparator = () => React.createElement("hr");
`

const TOOLTIP = `
  exports.SimpleTooltip = (props) => props.children;
  exports.TooltipProvider = (props) => props.children;
`

function resolveSource(file: string): string {
  // 28 Nov 2026: an import may name a folder (components/ui/icons became one on 26 Nov); its index file is the module.
  for (const candidate of [file, `${file}.ts`, `${file}.tsx`, path.join(file, "index.ts"), path.join(file, "index.tsx")]) {
    if (existsSync(candidate) && /\.(ts|tsx|json)$/.test(candidate)) return candidate
  }
  throw new Error(`cannot resolve ${file}`)
}

async function recorderModules(): Promise<{ modules: Record<string, string>; entryId: string }> {
  // The recorder adopted the shared native Button (main, 3 Oct): load it and its
  // packages the same way the other mounted harnesses do.
  const nativeButton = await codevalancheNativeButtonModuleMap()
  // The microphone's hover is the library tooltip since 9 Nov 2026; here it draws its trigger only.
  const modules: Record<string, string> = { "@/components/ui/dropdown-menu": DROPDOWN, "@/components/ui/tooltip": TOOLTIP, ...nativeButton }
  const provided = new Set(["react", "react/jsx-runtime", "lucide-react", /* the panel bundle carries the real one */ "zod", "@/components/ui/dropdown-menu", "@/components/ui/tooltip", ...Object.keys(nativeButton)])
  async function add(file: string): Promise<string> {
    const id = path.relative(ROOT, file).replaceAll("\\", "/")
    const stubKey = id.replace(/\.(ts|tsx)$/, "")
    if (STUBBED_FILES[stubKey] !== undefined) {
      modules[`rec:${stubKey}`] = STUBBED_FILES[stubKey]!
      return `rec:${stubKey}`
    }
    const key = `rec:${id}`
    if (modules[key]) return key
    modules[key] = " "
    let source = /* a JSON file is a module that exports its content (the icon set imports one since 26 Nov) */ ts.transpileModule((file.endsWith(".json") ? "module.exports = " : "") + await fs.readFile(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
      fileName: file.endsWith(".json") ? file + ".js" : file,
    }).outputText
    for (const match of [...source.matchAll(/require\("([^"]+)"\)/g)]) {
      const specifier = match[1]!
      if (provided.has(specifier)) continue
      if (!specifier.startsWith(".") && !specifier.startsWith("@/")) throw new Error(`unstubbed package ${specifier} in ${id}`)
      const target = specifier.startsWith("@/") ? path.join(ROOT, specifier.slice(2)) : path.resolve(path.dirname(file), specifier)
      const child = await add(resolveSource(target))
      source = source.replaceAll(`require("${specifier}")`, `require(${JSON.stringify(child)})`)
    }
    modules[key] = source
    return key
  }
  const entryId = await add(path.join(ROOT, RECORDER))
  return { modules, entryId }
}

export async function buildVoicePanelBundle(options: { entry: string; coordinator?: boolean }): Promise<string> {
  const recorder = await recorderModules()
  const modules: Record<string, string> = {
    ...recorder.modules,
    "./codevalancheComposerLiveDictationOverlay.ts": "module.exports = require('rec:app/studio/_components/codevalancheComposerLiveDictationOverlay.ts');",
    "./containers/agentChatDictationDraftActions.ts": ts.transpileModule(await fs.readFile(path.join(ROOT, "app/studio/_components/containers/agentChatDictationDraftActions.ts"), "utf8"), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},fileName:"dictation.ts"}).outputText,
    "../codevalancheComposerVoiceModel.ts": "module.exports = require('rec:app/studio/_components/codevalancheComposerVoiceModel.ts');",
    "./CodevalancheComposerVoiceRecorder": `module.exports = require(${JSON.stringify(recorder.entryId)});`,
    "./CodevalancheComposerVoiceMode": `
      const React = require("react");
      // ramura idle reala: \`if (!blockerNotice) return <>{idle}</>\` (CodevalancheComposerVoiceMode.tsx:278-283)
      exports.CodevalancheComposerVoiceMode = (props) => React.createElement(React.Fragment, null,
        props.renderIdle ? props.renderIdle({ start: () => {}, shortcutLabel: null, noticeId: null }) : null);
    `,
    "./useCodevalancheComposerVoiceDictation": `
      globalThis.__pending = globalThis.__pending || [];
      exports.useCodevalancheComposerVoiceDictation = () => { const route=globalThis.__dictationRoute||'local'; return ({
        engine: route==='local'?{kind:'local'}:{kind:'provider',providerId:route,endpoint:'synthetic'}, engineLabel: undefined,
        transcribe: () => { (globalThis.__transcribeRoutes ||= []).push(route); return new Promise((resolve, reject) => globalThis.__pending.push({ resolve, reject })); },
        voiceModePreferences: { voiceURI: null, rate: 1, turnEndSilenceMs: 900, muted: false, bargeIn: true },
      }); };
    `,


  }
  if (options.coordinator) {
    modules["./codevalancheStudioCoordinatorContext.tsx"] = 'exports.useCodevalancheStudioCoordinator = () => ({workspaceId:"ws", conversationId:"conv-A", overview:{tasks:[]}})'
    modules["./CodevalancheComposerVoiceMode"] = 'exports.CodevalancheComposerVoiceMode = props => { globalThis.__say = props.onSend; return null }'
  }
  return buildPanelBundle({ entry: options.entry, modules })
}

export function voicePanelEntry(): string {
  const source = `
    const React = require("react");
    const { createRoot } = require("react-dom/client");
    const { CodevalancheStudioChatPanel } = require("panel");
    const modelA = { id: "codex:gpt-a", provider: "codex", source: "live-discovery", modelChoice: { connectionId: "account-a", driverId: "codex", modelId: "gpt-a", harnessId: "codex" } };
    globalThis.fetch = ((original) => async (url, init) => {
      if (String(url).startsWith("/api/codevalanche-desktop/harness-commands")) {
        return new Response(JSON.stringify({ schema: "codevalanche.harness-commands@2", status: "unsupported", commands: [], limitations: [], provenance: { kind: "codex-pinned", source: "verify" } }));
      }
      return original(url, init);
    })(globalThis.fetch.bind(globalThis));
    const dictation = require("./containers/agentChatDictationDraftActions.ts");
    let ownerSerial = 0;
    let owner = { token: "owner-0", workspaceId: "ws", conversationId: "conv-A", conversationKey: "ws:conv-A" };
    const state = { conv: "conv-A", readOnlyReason:null, prompts: { "conv-A": "A typed", "conv-B": "B typed", "conv-E": "" }, runs: [], writes: [] };
    // Conversatia ACTIVA ca in container (activeConversationKeyRef, useStudioConversationChatStates.ts:481): se schimba la COMMIT.
    const committed = { conv: state.conv, prompt: state.prompts[state.conv] };
    let rerender = () => {};
    const workspace = { id: "ws", name: "Workspace", rootDir: "C:/repo", gitInitialized: false };
    const nativePermission = { contractId: "codex", value: "test-profile", native: { permissions: "test-profile" } };
    function App() {
      const draftOwner = owner;
      draftOwner.readOnlyReason = state.readOnlyReason;
      const [, force] = React.useState(0);
      rerender = () => force((n) => n + 1);
      React.useLayoutEffect(() => { committed.conv = state.conv; committed.prompt = state.prompts[state.conv]; });
      const chatInputRef = React.useRef(null);
      return React.createElement(React.Fragment, null,
        React.createElement("div", { "data-testid": "conv-marker", "data-conv": state.conv, hidden: true }),
        React.createElement(CodevalancheStudioChatPanel, {
          selectedWorkspace: workspace, workspaces: [workspace], conversationId: state.conv, readOnlyReason:state.readOnlyReason, intakeReport: null, conversation: null,
          agentLoopHistory: [], sourceDecisionDiagnostics: [], activityLedger: null, latestRun: null, runPlan: {}, showInitialBrief: false,
          pendingPrompt: null, pendingPromptCreatedAt: null, pendingPromptAttachments: [], queuedPrompts: [],
          localEntries: [], workspaceRevisionNotice: null, chatModelNotices: [], desktopAgentProjection: null, desktopAgentRunHistory: [], usageLimitWarning: null,
          onDismissUsageLimitWarning() {}, providerUsageLimitFlags: {}, activeGoal: null, conversationGoals: [], goalListVisible: false,
          goalNowMs: 0, goalActionPending: null, onCancelDesktopAgentRun() {}, onRecoverDesktopAgentRun() {}, onSubmitDesktopAgentUserQuestion() {},
          onApproveDesktopAgentApproval() {}, onDenyDesktopAgentApproval() {}, onPauseActiveGoal() {}, async onCompleteActiveGoal() { return true; },
          onResumeActiveGoal() {}, onStopActiveGoal() {}, desktopAgentRevertState: null, runningStatusLabel: "", runningMode: "write",
          runningElapsedMs: 0, latestReviewCompare: null, runningReviewCompare: null, copiedChatMessageId: null,
          collapsedChangedFilesByMessageId: {}, showScrollToBottom: false, chatScrollRef: React.createRef(), anchorSpacerRef: React.createRef(), chatInputRef,
          agentPrompt: state.prompts[state.conv] ?? "", composerReferences: [], onChangeComposerReferences() {}, pendingAttachments: globalThis.__fileDraft ? [{localId:"only-draft",name:"file.txt",status:"ready",mimeType:"text/plain",size:5}] : [], isSubmittingPrompt: false,
          isRunningAgent: !!globalThis.__fileDraft, chatModelPickerAnchor: null, chatModelPickerRef: React.createRef(),
          chatModelsStatus: "ready", availableChatModelIntelligenceSet: new Set(["low", "medium", "high"]), chatModelFallbackNote: "",
          chatModelPickerOpen: false, orderedChatModelOptions: [modelA], selectedChatModel: modelA, nativePermission, nativePermissionPolicyReady: true,
          onSelectNativePermission() {}, selectedChatModelId: modelA.id, selectedChatModelIntelligence: "medium", selectedChatModelIntelligenceLabel: "medium",
          selectedChatModelShortLabel: modelA.id, selectedChatModelTriggerShortLabel: modelA.id, chatModelTriggerLabel: modelA.id, chatModelTriggerTitle: modelA.id,
          chatModelPickerView: "root", desktopModeEnabled: true, onScroll() {}, onScrollToBottom() {}, onReviewRunningChanges() {},
          dictationOwnerId: owner.token,
          composerExecutionContext: undefined, onChangeComposerExecutionContext() {},
          // Ca handleRunAgentLoop real (agentChatSubmitEntryActions.ts:129): liveAgentPrompt = chatInputRef.current?.value ?? chat.agentPrompt,
          // pe conversatia ACTIVA a containerului (activeConversationKey).
          onRunAgentLoop(event, submission, context) {
            event.preventDefault();
            if (context?.coordinatorVoice) { state.runs.push(context.coordinatorVoice); return "accepted"; }
            const sent = chatInputRef.current ? chatInputRef.current.value : committed.prompt;
            // buildAgentChatSubmitDraftPlan (agentChatSubmitDraftPlan.ts:66-69): prompt gol fara atasamente -> eroare "promptRequired", nicio rulare.
            if (!sent.trim()) { state.refusals = (state.refusals || []).concat([{ conv: committed.conv, reason: "promptRequired" }]); return "refused"; }
            state.runs.push({ conv: committed.conv, sent, lastCommittedPrompt: committed.prompt });
            return "accepted";
          },
          onComposerValidationError() {}, onQueueAgentPrompt() {}, onRemoveQueuedPrompt() {}, onMoveQueuedPrompt() {}, onMakeQueuedPromptNext() {},
          onEditQueuedPrompt() {}, onClearQueuedPrompts() {}, onRefreshWorkspaceRevisionNotice() {}, onDismissWorkspaceRevisionNotice() {},
          // Ca handleChangeAgentPrompt real (useAgentChatSubmittedPromptGuard.ts:31-46 -> useStudioComposerController.ts:241-249): conversatia ACTIVA la apel.
          onChangeAgentPrompt(value) { state.writes.push({ conv: committed.conv, value }); state.prompts[committed.conv] = value; rerender(); },
          onAppendVoiceTranscript(text) {
            return dictation.appendAgentChatDictationToOwner({ owner: draftOwner, text, activeConversationKey: "ws:" + committed.conv,
              readPrompt: target => state.prompts[target.conversationId] || "", releaseSubmittedPrompt() {},
              changeActivePrompt(value) { state.prompts[committed.conv] = value; state.writes.push({conv:committed.conv,value}); rerender(); },
              changeStoredPrompt(target, patch) { state.prompts[target.conversationId] = patch.body; state.writes.push({conv:target.conversationId,value:patch.body}); rerender(); },
            });
          },
          onRecoverRejectedComposerText: (text) => text, onAddAttachmentFiles() {},
          onRemoveAttachment() {}, onDismissAttachmentFeedback() {}, onCopyChatMessage() {}, onBranchChatMessage() {}, onToggleChangedFiles() {},
          onUndoChangedFiles() {}, onReviewFileDecision() {}, onReviewHunkDecision() {}, onApplyHunkChoices() {}, onReviewHunkComment() {},
          onReviewHunkCommentEdit() {}, onReviewHunkCommentDelete() {}, aiReviewDecisions: {}, aiReviewComments: {},
          isPendingInitialStartNow: () => false, onStopAgentRun() {},
          onSetChatModelPickerOpen() {}, onSelectChatModelIntelligence() {}, onSelectChatModelWithIntelligence() {}, onSelectChatModelId() {},
          onSetChatModelPickerView() {}, onCreateConversationInWorkspace() {},
        }));
    }
    const mountedRoot = createRoot(document.getElementById("root"));
    mountedRoot.render(React.createElement(App));
    const frame = (rms) => ({ samples: new Int16Array(320), rms, peak: rms });
    globalThis.__v = {
      speech() { globalThis.__nextFrames = [...Array.from({ length: 15 }, () => frame(0.001)), ...Array.from({ length: 40 }, () => frame(0.3)), ...Array.from({ length: 20 }, () => frame(0.001))]; },
      click(selector) { const node = document.querySelector(selector); if (!node) throw new Error("missing " + selector); node.click(); },
      enabled(selector) { const node = document.querySelector(selector); return Boolean(node) && !node.disabled; },
      switchTo(conv) { owner = { token: "owner-" + (++ownerSerial), workspaceId: "ws", conversationId: conv, conversationKey: "ws:" + conv }; state.conv = conv; rerender(); },
      materialize(conv) { state.prompts[conv] = ""; dictation.materializeAgentChatDictationOwner(owner, {workspaceId:"ws",fromConversationId:state.conv,toConversationId:conv,conversationKey:"ws:"+conv}); state.conv=conv; rerender(); },
      pendingCount() { return globalThis.__pending.length; },
      setReadOnly(reason) { state.readOnlyReason=reason;rerender(); },
      setDestination(route) { globalThis.__dictationRoute=route;rerender(); },
      holdCapture() { globalThis.__holdCapture=true; },
      releaseCapture() { globalThis.__holdCapture=false;globalThis.__releaseCapture?.(); },
      resolve(text) { globalThis.__pending.shift().resolve({ text, detectedLanguage: null, engine: "fake" }); },
      reject(message) { globalThis.__pending.shift().reject(new Error(message)); },
      unmount() { mountedRoot.unmount(); },
      read() {
        const textarea = document.querySelector("form#codevalanche-agent-composer textarea");
        return { conv: state.conv, committed: committed.conv, prompts: { ...state.prompts }, runs: JSON.parse(JSON.stringify(state.runs)), refusals: state.refusals || [], writes: JSON.parse(JSON.stringify(state.writes)),
          textarea: textarea ? textarea.value : null, captures:globalThis.__captures||0, routes:globalThis.__transcribeRoutes||[], cancellations: globalThis.__cancellations || 0 };
      },
    };
  `
  return ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: "verify-entry.ts" }).outputText
}
