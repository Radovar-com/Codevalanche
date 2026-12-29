/** Real admission, reducer, ChatMessage and composer layout, mounted in Chromium.
 * Only transport/admission promises and unrelated controls are stood in for.
 * Holding the native lifecycle boundary recreates the chunk-load/start gap.
 */
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

const LONG_MODEL_LABEL = "fixture-model"

const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { TooltipProvider } from "@/components/ui/tooltip";
  import { CodevalancheStudioChatComposerView } from "@/app/studio/_components/CodevalancheStudioChatComposerView";
  import { useCodevalancheStudioComposerFooterLayout } from "@/app/studio/_components/useCodevalancheStudioComposerFooterLayout";
  import { useCodevalancheStudioComposerEditorLayout } from "@/app/studio/_components/useCodevalancheStudioComposerEditorLayout";
  import { readCodevalancheStudioNativePermissionCatalog } from "@/app/studio/_components/codevalancheStudioNativePermissionModel";
  import { clearAgentChatDraftSubmissionOnNavigation, createAgentChatSubmitAdmissionActions } from "@/app/studio/_components/containers/agentChatSubmitAdmissionActions";
  import { createInitialStudioChatState, studioReducer } from "@/app/studio/_state/studioReducer";
  import { ChatMessage } from "@/app/studio/_components/CodevalancheStudioChatTimeline";

  const noop = () => {};
  const keyRef = { current: "workspace:draft-new" };
  const ticket = { conversationKey: keyRef.current, modelAuthorityIdentity: "account", modelAuthorityEpoch: "epoch", workspaceId: "workspace" };
  let releaseCreation, releaseRun, ensureRoute, creationCount = 0, runCount = 0;
  let startedAt = null;
  const samples = [], commits = []; let keyStart = null;
  let identityCurrent = true;
  let nextCreationRejects = false;
  let routeCalled = false;
  const nativePermissions = [];
  document.addEventListener("keydown", event => {
    if (event.key.length === 1) keyStart = performance.now();
    if (event.key === "Enter" && startedAt === null) startedAt = performance.now();
  }, true);
  const catalog = readCodevalancheStudioNativePermissionCatalog({ ok: true, harnessId: "codex", providerSupported: true,
    profiles: [":read-only", ":workspace", ":danger-full-access"].map((id) => ({ id, description: null, allowed: true })) });
  const modelChoice = { driverId: "codex", connectionId: "fixture-account", modelId: "fixture-model", harnessId: "codex" };
  const model = { id: "codex:fixture-model", label: "${LONG_MODEL_LABEL}", provider: "codex", modelChoice };

  function Harness() {
    const [permission, setPermission] = React.useState({ contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } });
    const permissionRef = React.useRef(permission); permissionRef.current = permission;
    const [width, setWidth] = React.useState(760);
    const [chat, setChat] = React.useState(createInitialStudioChatState());
    const [conversationId, setConversationId] = React.useState("draft-new");
    const [presentation, setPresentation] = React.useState(null);
    const chatRef = React.useRef(chat); chatRef.current = chat;
    const saved = React.useRef(new Map());
    const isSubmittingRef = React.useRef(new Map());
    const previousKeyRef = React.useRef(keyRef.current);
    const dispatchFor = (key, action) => {
      if (key === keyRef.current) setChat(current => studioReducer({ chat: current }, action).chat);
      else saved.current.set(key, studioReducer({ chat: saved.current.get(key) || createInitialStudioChatState() }, action).chat);
    };
    const value = chat.agentPrompt;
    React.useEffect(() => {
      clearAgentChatDraftSubmissionOnNavigation(previousKeyRef.current, keyRef.current, dispatchFor);
      previousKeyRef.current = keyRef.current;
    }, [conversationId]);
    const setValue = body => dispatchFor(keyRef.current, { type: "chat/setPrompt", prompt: body });
    const context = () => ({ workspaceId: "workspace", conversationId, conversationKey: keyRef.current, selectedPath: null });
    const admission = createAgentChatSubmitAdmissionActions({
      input: { selectedWorkspace: { id: "workspace", rootDir: "C:/fixture" }, setError: noop },
      router: { push: () => { routeCalled = true; }, refresh: noop }, isSubmittingRef,
      admissionCancelLatchRef: { current: { markAttempt: noop, clearAttempt: noop } },
      setSubmissionPresentation: setPresentation, materializingDraftsRef: { current: { open: () => ({ settle: noop }) } },
      activeStudioRunRegistry: { hasBlocking: () => false }, adoptActiveRunContext: noop, getActiveRunContext: context,
      activeConversationKeyRef: keyRef, dispatchChatActionForConversation: dispatchFor,
      getConversationChatState: key => key === keyRef.current ? chatRef.current : saved.current.get(key),
      latestModelAuthorityIdentityRef: { current: "account" }, latestModelAuthoritySurfaceRef: { current: ticket },
      captureCurrentModelAuthorityTicket: () => ticket, isModelAuthorityTicketCurrent: () => identityCurrent,
      isRunModelAuthorityCurrent: () => identityCurrent, runWithCurrentModelAuthority: () => ({ started: identityCurrent }),
      beginModelAuthorityContinuation: () => ({ finish: noop }), patchActiveComposerDraft: noop,
      createRunPresentationScope: () => ({ setError: noop }),
      materializeDraftConversationForSubmit: draft => { creationCount++; return new Promise(resolve => {
        releaseCreation = () => resolve(nextCreationRejects ? null : { draft: { ...draft, conversationId: "accepted" },
          runContext: { ...context(), conversationId: "accepted", conversationKey: "workspace:accepted" } });
      }); },
      finalizeNativePermissionForSubmit: async () => structuredClone(permissionRef.current),
      restoreSubmittedDraftToComposer: (draft, ctx) => dispatchFor(ctx.conversationKey, { type: "chat/setPrompt", prompt: draft.body }),
      runCodevalancheDesktopAgentProtocolDraft: (draft, ctx, options) => {
        nativePermissions.push(draft.nativePermission);
        runCount++; ensureRoute = options.ensureSubmittedConversationRoute;
        return new Promise(resolve => { releaseRun = () => resolve(); });
      },
    });
    const submit = event => {
      event.preventDefault();
      if (startedAt === null) startedAt = performance.now();
      const body = chatInputRef.current.value;
      if (!body.trim()) return;
      void admission.submitDraftAfterPermission({ draft: { id: "submitted", body, attachments: [], mode: "agent", conversationId,
        createdAt: "2026-10-10T12:00:00Z", modelId: model.id, modelChoice },
        submittedModelId: model.id, submittedModel: model, modelAuthorityTicket: ticket, isPermissionPolicyCurrent: () => true });
    };
    const pending = chat.pendingPrompt;
    const isNewDraft = conversationId === "draft-new" && !pending;
    React.useLayoutEffect(() => {
      if (startedAt !== null) samples.push({ elapsedMs: performance.now() - startedAt, pending: pending?.body || null,
        y: document.querySelector("form").getBoundingClientRect().top });
      if (keyStart !== null) { commits.push(performance.now() - keyStart); keyStart = null; }
      globalThis.__newChat = { commits, read: () => ({ creationCount, runCount, samples, routeCalled, value: chatRef.current.agentPrompt, nativePermissions }),
        open: (id) => flushSync(() => {
          saved.current.set(keyRef.current, chatRef.current);
          keyRef.current = "workspace:" + id;
          setConversationId(id);
          setChat(saved.current.get(keyRef.current) || { ...createInitialStudioChatState(), isRunningAgent: ["0","1","2"].includes(id) });
        }),
        addPaste: () => dispatchFor(keyRef.current, { type: "chat/addPendingAttachment", attachment: {
          localId: "local", id: "stored", fileName: "paste.txt", kind: "document", sizeBytes: 6, previewText: "st", status: "ready", mimeType: "text/plain",
          largePaste: { charCount: 6, byteCount: 6, lineCount: 1 },
        }}),
        creation: () => releaseCreation(), reject: () => { nextCreationRejects = true; releaseCreation(); },
        stale: () => { identityCurrent = false; }, finish: () => releaseRun(),
        route: () => { ensureRoute(); keyRef.current = "workspace:accepted"; setConversationId("accepted");
          setChat(saved.current.get(keyRef.current) || { ...createInitialStudioChatState(), pendingPrompt: pending }); },
        newDraft: () => { keyRef.current = "workspace:draft-new"; setConversationId("draft-new");
          setChat(saved.current.get(keyRef.current) || createInitialStudioChatState()); },
        leave: () => { keyRef.current = "workspace:other"; setConversationId("other"); setChat(createInitialStudioChatState()); },
      };
    });
    const [recording, setRecording] = React.useState(false);
    const [, setPaint] = React.useState(0);
    const chatInputRef = React.useRef(null);
    const fileInputRef = React.useRef(null);
    const folderInputRef = React.useRef(null);
    const { composerFormRef, composerFooterLayout } = useCodevalancheStudioComposerFooterLayout();
    useCodevalancheStudioComposerEditorLayout({ textareaRef: chatInputRef, value, densityScale: 1,
      isVoiceRecording: recording, layoutKey: false });
    React.useLayoutEffect(() => {
      window.__composer = { setWidth: (next) => flushSync(() => setWidth(next)), setValue: (next) => flushSync(() => setValue(next)),
        repaint: () => flushSync(() => setPaint((count) => count + 1)) };
    });
    const input = {
      isRunningAgent: chat.isRunningAgent, isSubmittingPrompt: Boolean(presentation), recoveryContinuePending: false, desktopAgentProjection: null,
      selectedWorkspace: { id: "workspace", rootDir: "C:/fixture", gitInitialized: false }, conversationId,
      chatInputRef, agentPrompt: value, onChangeAgentPrompt: setValue, onStopAgentRun: noop,
      composerReferences: chat.composerReferences, queuedPrompts: chat.queuedPrompts,
      pendingAttachments: chat.pendingChatAttachments, attachmentFeedback: null, attachmentCapabilityNotice: null, composerAnnotationChips: null,
      onRemoveAttachment: localId => dispatchFor(keyRef.current, { type: "chat/removePendingAttachment", localId }), onDismissAttachmentFeedback: noop, onDismissAttachmentCapabilityNotice: noop, onAddAttachmentFiles: noop,
      selectedChatModel: model, selectedChatModelId: model.id, defaultChatModelId: model.id,
      nativePermissionCatalog: catalog, nativePermissionDiscoveryStatus: "ready", nativePermissionPolicyReady: true,
      nativePermissionVocabulary: null, nativePermissionPreferredProfileId: permission.value,
      nativePermission: permission,
      onSelectNativePermission: setPermission, onRetryNativePermissionDiscovery: noop,
      chatModelsStatus: "live", chatModelPickerOpen: false, onSetChatModelPickerOpen: noop, chatModelPickerRef: { current: null },
      orderedChatModelOptions: [model], nativeChatModelOptions: [model], chatModelAccountSelections: {},
      selectedChatModelIntelligence: "max", selectedChatModelIntelligenceLabel: "Max",
      selectedChatModelShortLabel: "${LONG_MODEL_LABEL}", selectedChatModelTriggerShortLabel: "${LONG_MODEL_LABEL}",
      chatModelTriggerLabel: "${LONG_MODEL_LABEL}", chatModelTriggerTitle: "${LONG_MODEL_LABEL}",
      onSelectChatModelIntelligence: noop, onSelectChatModelWithIntelligence: noop, onSelectChatModelId: noop, onSetChatModelPickerView: noop,
      onRetryChatModels: noop, contextOccupancySnapshot: null, dictationOwnerId: "owner", onAppendVoiceTranscript: noop,
    };
    const levels = ["low", "medium", "high", "max"];
    return <TooltipProvider><div data-studio-viewport style={{ width, height: 700 }} className="bg-[var(--codevalanche-studio-panel-bg)]">
      <div className="flex h-full flex-col">
        {!isNewDraft ? <div className="flex-1 overflow-auto">{pending ? <ChatMessage id="pending-agent-prompt" role="user" title="You" body={pending.body}
          createdAt={pending.createdAt} conversationId={conversationId} workspaceId="workspace" workspaceRoot="C:/fixture"
          changedPaths={[]} changedFiles={[]} changedFileDiffs={[]} onCopy={noop} onToggleChangedFiles={noop} /> : null}</div> : null}
        <CodevalancheStudioChatComposerView
          input={input}
          attachmentPreviewState={{ previewAttachment: null, attachmentPreviewZoom: 1, openAttachmentPreview: noop, closeAttachmentPreview: noop, adjustAttachmentPreviewZoom: noop }}
          projectContextOwner={{ isCreatingContextWorkspace: false, contextWorkspaceError: null, handleAdoptFolder: noop, handleCreateContextWorkspace: async () => null,
            additionalFolderPaths: [], removeAdditionalFolder: noop, environmentSelection: null, setEnvironmentSelection: noop }}
          referenceActions={{ handleProjectPickerOpenChange: noop, selectComposerWorkspace: noop, selectComposerIndividualTask: async () => {},
            setSlashCommandTriggerFromTextarea: noop, dismissComposerTriggerMenu: noop, focusComposerAt: noop, insertComposerTrigger: noop,
            openSlashCommandMenuFromAddMenu: noop, applyComposerReferencePick: noop, removeComposerReference: noop, executeSlashCommand: noop }}
          submitActions={{ handleComposerFormSubmit: submit, handleComposerKeyDown: event => { if (event.key === "Enter") { event.preventDefault(); event.currentTarget.form.requestSubmit(); } }, handlePasteAttachment: noop,
            handleSelectCheckout: noop, ingestComposerLargeText: () => false, openComposerAttachmentPicker: noop, syncAgentPromptFromTextarea: noop }}
          activeSlashCommandDescendant={undefined} attachmentPreviewZoomPercent={100} canQueuePrompt={false} canSubmitPrompt={value.trim().length > 0}
          composerAttachmentAffordance={{ enabled: true, disabledReason: null }} composerBannerStack={[]}
          composerFooterLayout={composerFooterLayout} composerFormRef={composerFormRef} composerReadOnlyReason={null}
          composerReferenceBlockingNotice={null} composerReferenceEntries={[]} composerReferencesDeliverable={false}
          composerTextareaDisabled={false} composerTriggerMenu={null} dismissedComposerTriggerTokenRef={{ current: null }}
          fastModeAvailability={{ available: false }} fastModeBindingKey={null} fastModeEnabled={false}
          fileInputRef={fileInputRef} filteredProjectWorkspaces={[]} folderInputRef={folderInputRef} followUpNotice={null}
          hasComposerBannerStack={false} hasComposerTopChrome={false} hasGoalCardContent={false} hasOperationalComposerBanners={false}
          isDraggingFiles={false} isIndividualTaskContext={false} isNewConversationDraft={isNewDraft}
          isVoiceRecording={recording} noModelNotice={null} projectPickerOpen={false} projectPickerQuery="" projectPickerWorkspaces={[]}
          projectSwitchStatus={null} queueBanner={undefined} queuedSteerPanelProps={{}} retainedContextOccupancy={null}
          runPlanHudView={{ visible: false }} selectedChatModelBaseEffortLevels={levels} selectedChatModelEffortLevels={levels}
          selectedChatModelPolicyOption={null} selectedModelReason={null} selectedProjectLabel="Fixture"
          setComposerTriggerMenu={noop} setFastModeSelection={noop} setIsDraggingFiles={noop} setIsVoiceRecording={setRecording}
          setProjectPickerQuery={noop} setSlashCommandActiveIndex={noop} showProjectPicker={false} slashCommandActiveIndex={0}
          slashCommandMenuOpen={false} slashCommandMenuRef={{ current: null }} slashCommandOptions={[]} slashCommandsDisabledReason={null}
          slashCommandNotice={null} slashMenuCommands={[]} studioTranslator={{ t: (key) => key }} sendVoiceModeUtterance={async () => "accepted"}
          tasksHomeWorkspace={null} voiceDictation={{ engine: { kind: "local" }, engineLabel: null, transcribe: async () => ({ text: "" }), voiceModePreferences: {} }}
          voiceFinishRef={{ current: null }} voiceModeOwnerId="owner" voiceModeReplyRef={{ current: null }}
        />
      </div>
    </div></TooltipProvider>;
  }
  createRoot(document.getElementById("root")).render(<Harness />);
  window.__ready = true;
`

const BASE_STUBS = {
  "app/studio/_components/containers/useStudioConversationChatStates": "exports.beginStudioConversationChatDraftAuthorityHandoff = () => true; exports.retargetStudioConversationChatDraftAuthority = () => true;",
  "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + `
    const renderMessage = exports.translateCodevalancheStudio;
    exports.translateCodevalancheStudio = (key, values) => {
      if (key === "studio.core.startANewTaskIn") performance.mark("project-heading");
      return renderMessage(key, values);
    };
    exports.translateCodevalancheStudioMessage = (message) => typeof message === "string" ? message : exports.translateCodevalancheStudio(message.key, message.values);
    exports.createCodevalancheStudioMessage = (key, values) => ({ key, values });
  `,
  "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection = () => "ltr"; exports.readCodevalancheTextDirection = () => "ltr"; exports.useCodevalancheLocalization = () => ({ translator: { locale: "en", formattingLocale: "en-US", t: (key) => key }, systemLocales: ["en"], timeZone: "UTC" });',
  "app/studio/_components/CodevalancheStudioCompanionMount": "exports.CodevalancheStudioCompanionMount = () => null;",
  "app/studio/_components/CodevalancheStudioComposerBannerStack": "exports.CodevalancheStudioComposerBannerStack = () => null;",
  "app/studio/_components/CodevalancheStudioChatAttachmentPreviewDialog": "exports.CodevalancheStudioChatAttachmentPreviewDialog = () => null;",
  "app/studio/_components/CodevalancheStudioChatProjectContextPicker": "exports.CodevalancheStudioChatProjectContextPicker = () => null;",
  "app/studio/_components/CodevalancheStudioComposerEnvironmentPicker": "exports.CodevalancheStudioComposerEnvironmentPicker = () => null;",
  "app/studio/_components/CodevalancheStudioSlashCommandMenu": "exports.CodevalancheStudioSlashCommandMenu = () => null;",
  "app/studio/_components/useCodevalancheModelFavorites": "exports.useCodevalancheModelFavorites = () => ({ version: 1, items: [] });",
  "app/studio/_components/useCodevalancheModelFavoritesToggle": "exports.useCodevalancheModelFavoritesToggle=()=>async()=>\"failed\";",
}

const STUBS = {
  ...BASE_STUBS,
  // Two fixed-size controls standing in for the microphone and its menu, in
  // one box like the real recorder's idle microphone.
  "app/studio/_components/CodevalancheComposerVoiceMode": `
    exports.CodevalancheComposerVoiceMode = (props) => props.renderIdle({ start() {}, shortcutLabel: null, noticeId: "voice-notice" });
  `,
  "app/studio/_components/CodevalancheComposerVoiceRecorder": `
    const React = require("react");
    exports.CodevalancheComposerVoiceRecorder = () => React.createElement("div", { style: { display: "inline-flex", flex: "none" } },
      React.createElement("button", { type: "button", "aria-label": "Dictate", style: { width: 32, height: 32, flex: "none" } }),
      React.createElement("button", { type: "button", "aria-label": "Voice options", style: { width: 20, height: 32, flex: "none" } }));
  `,
}

type Sample = { elapsedMs: number; pending: string | null; y: number }
declare global {
  var __newChat: {
    read(): { creationCount: number; runCount: number; samples: Sample[]; routeCalled: boolean; value: string; nativePermissions: {value:string}[] }
    commits: number[]; open(id: string): void; addPaste(): void; creation(): void; reject(): void; stale(): void; finish(): void; route(): void; newDraft(): void; leave(): void
  }
}
let bundle: string | undefined
async function mount(t: TestContext) {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 900, height: 760 } })
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.stack ?? error.message))
  await page.route("**/codevalanche-mark*.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg"/>' }))
  await page.setContent('<div id="root"></div>')
  await page.addStyleTag({ content: await motionRegressionCss() })
  bundle ??= await buildCodevalancheChromiumBundle({ entry: ENTRY,
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('No diagrams in the submission fixture')}};",
    }, stubsByModule: STUBS })
  await page.addScriptTag({ content: bundle })
  try { await page.waitForSelector("textarea") }
  catch (error) { throw new Error(`composer fixture did not mount: ${errors.join(" | ")}`, { cause: error }) }
  assert.deepEqual(errors, [])
  await page.locator("textarea").fill("Ship this change")
  return { page }
}

test("Ask changed to Full while first creation waits reaches native admission, and later picks affect the next turn", async t => {
  const { page } = await mount(t)
  await page.locator("textarea").press("Enter")
  const picker = page.getByTestId("codevalanche-native-permission-picker")
  await picker.press("Enter")
  await page.locator('[role="menuitemradio"][data-permission-mode=":danger-full-access"]').click()
  await page.evaluate(() => globalThis.__newChat.creation())
  await page.waitForFunction(() => globalThis.__newChat.read().runCount === 1)
  assert.equal((await page.evaluate(() => globalThis.__newChat.read())).nativePermissions[0].value, ":danger-full-access")
  await picker.press("Enter")
  await page.locator('[role="menuitemradio"][data-permission-mode=":read-only"]').click()
  assert.equal((await page.evaluate(() => globalThis.__newChat.read())).nativePermissions[0].value, ":danger-full-access",
    "an admitted native turn retains its Full snapshot while the next-turn picker changes")
})

test("Enter renders the first message before delayed creation and keeps it while native admission is delayed", async t => {
  const { page } = await mount(t)
  const initialY = await page.locator("form").evaluate(el => el.getBoundingClientRect().top)
  await page.locator("textarea").press("Enter")
  await page.waitForSelector('[data-testid="studio-chat-message-user"]')
  const first = await page.evaluate(() => globalThis.__newChat.read())
  const sample = first.samples.find(sample => sample.pending === "Ship this change")!
  assert.ok(sample.elapsedMs < 100, `Enter to committed message took ${sample.elapsedMs.toFixed(1)}ms`)
  t.diagnostic(`Enter → first user-message render: ${sample.elapsedMs.toFixed(1)}ms with conversation creation held open`)
  // Owner, 9 Nov 2026: the start page already draws the composer at the
  // bottom, so sending the first message moves it not at all.
  assert.ok(Math.abs(sample.y - initialY) <= 1, `the composer stays where it was at the bottom (${initialY} -> ${sample.y})`)
  assert.ok(initialY > 300, `and that place is the bottom (${initialY})`)
  assert.equal(first.creationCount, 1)
  assert.equal(first.runCount, 0, "no native run starts before creation resolves")
  await page.evaluate(() => globalThis.__newChat.creation())
  await page.waitForFunction(() => globalThis.__newChat.read().runCount === 1)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await page.locator('[data-testid="studio-chat-message-user"]').count(), 1,
    "native lifecycle loading must not retract the optimistic message or re-center the composer")
  const beforeRoute = await page.evaluate(() => globalThis.__newChat.read())
  assert.ok(beforeRoute.samples.every(sample => sample.pending === "Ship this change"), "every committed frame keeps the submitted message")
  assert.ok(beforeRoute.samples.every(frame => Math.abs(frame.y - sample.y) <= 1), "the composer never flies between placements")
  await page.evaluate(() => globalThis.__newChat.route())
  assert.equal(await page.locator('[data-testid="studio-chat-message-user"]').count(), 1, "accepted identity settles to one message")
  await page.evaluate(() => globalThis.__newChat.finish())
  assert.equal(await page.locator('[data-testid="studio-chat-message-user"]').count(), 1)
  await page.evaluate(() => globalThis.__newChat.newDraft())
  await page.waitForSelector("[data-testid='codevalanche-start-page-hero'] h2")
  assert.equal(await page.locator('[data-testid="studio-chat-message-user"]').count(), 0, "a later New task has no stale optimistic mirror")
})

test("a refused conversation creation removes the optimistic turn and returns the words", async t => {
  const { page } = await mount(t)
  await page.locator("textarea").press("Enter")
  await page.evaluate(() => globalThis.__newChat.reject())
  await page.waitForFunction(() => globalThis.__newChat.read().value === "Ship this change")
  assert.equal(await page.locator('[data-testid="studio-chat-message-user"]').count(), 0)
  assert.equal((await page.evaluate(() => globalThis.__newChat.read())).runCount, 0)
})

test("double Enter admits one first turn, then a rejected native start restores the draft", async t => {
  const { page } = await mount(t)
  await page.locator("textarea").evaluate(textarea => {
    // Both gestures precede React's commit, so the still-populated DOM editor
    // cannot accidentally protect the test by already having been cleared.
    for (let i = 0; i < 2; i++) textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  })
  assert.equal((await page.evaluate(() => globalThis.__newChat.read())).creationCount, 1)
  await page.evaluate(() => globalThis.__newChat.creation())
  await page.waitForFunction(() => globalThis.__newChat.read().runCount === 1)
  await page.evaluate(() => globalThis.__newChat.finish())
  await page.waitForFunction(() => globalThis.__newChat.read().value === "Ship this change", undefined, { timeout: 2000 })
  assert.equal(await page.locator('[data-testid="studio-chat-message-user"]').count(), 0)
})

test("changed authority during creation removes the optimistic turn and never starts a run", async t => {
  const { page } = await mount(t)
  await page.locator("textarea").press("Enter")
  await page.evaluate(() => { globalThis.__newChat.stale(); globalThis.__newChat.creation() })
  await page.waitForFunction(() => globalThis.__newChat.read().samples.at(-1)?.pending === null)
  assert.equal((await page.evaluate(() => globalThis.__newChat.read())).runCount, 0)
  assert.equal(await page.locator('[data-testid="studio-chat-message-user"]').count(), 0)
})

test("an old native start settling after leave and return cannot restore its words into a fresh New task", async t => {
  const { page } = await mount(t)
  await page.locator("textarea").press("Enter")
  await page.evaluate(() => globalThis.__newChat.creation())
  await page.waitForFunction(() => globalThis.__newChat.read().runCount === 1)
  await page.evaluate(() => globalThis.__newChat.leave())
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await page.evaluate(() => globalThis.__newChat.newDraft())
  await page.evaluate(() => globalThis.__newChat.finish())
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await page.locator("textarea").inputValue(), "", "the old run no longer owns the new draft")
  assert.equal(await page.locator('[data-testid="studio-chat-message-user"]').count(), 0)
})

test("late paste belongs to its original conversation and merges only on a fresh request", async t => {
  const { page } = await mount(t)
  const editor = page.locator("textarea")
  const show = page.getByTestId("studio-composer-pasted-text-show-in-field")
  await page.evaluate(() => {
    const fetch = window.fetch
    window.fetch = (url, init) => String(url).includes("chat-attachments")
      ? new Promise<Response>(resolve => {
          document.body.dataset.reading = "yes"
          document.addEventListener("answer", event => {
            delete document.body.dataset.reading
            resolve(new Response("stored", { status: (event as CustomEvent<number>).detail }))
          }, { once: true })
        }) : fetch(url, init)
    globalThis.__newChat.addPaste()
  })
  const startRead = async () => {
    await show.click()
    await page.waitForSelector("body[data-reading]", { timeout: 3000 })
  }
  const answer = (status = 200) => page.evaluate(async detail => {
    document.dispatchEvent(new CustomEvent("answer", { detail }))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  }, status)
  await startRead()
  await page.evaluate(() => globalThis.__newChat.open("other"))
  await editor.fill("other words")
  await answer()
  assert.equal(await editor.inputValue(), "other words")
  await page.evaluate(() => globalThis.__newChat.open("draft-new"))
  assert.equal(await editor.inputValue(), "Ship this change")
  await startRead()
  await page.evaluate(() => {
    globalThis.__newChat.open("other")
    globalThis.__newChat.open("draft-new")
  })
  await answer()
  assert.equal(await editor.inputValue(), "Ship this change")
  await startRead()
  await answer(403)
  assert.equal(await editor.inputValue(), "Ship this change")
  await startRead()
  // The card reports itself busy while it reads; a second press must change nothing.
  await show.click({ force: true })
  await editor.fill("new words")
  await answer()
  assert.equal(await editor.inputValue(), "new words\n\nstored")
  assert.equal(await show.count(), 0)
})

test("typing and returning to twenty drafts preserves each conversation", async t => {
  const { page } = await mount(t)
  const editor = page.locator("textarea")
  const headingCount = () => page.evaluate(() => performance.getEntriesByName("project-heading").length)
  const initialHeadings = await headingCount()
  assert.ok(initialHeadings > 0)
  const session = await page.context().newCDPSession(page)
  const before = await session.send("Runtime.getHeapUsage")
  for (let i = 0; i < 20; i++) {
    await page.evaluate(id => globalThis.__newChat.open(id), String(i))
    await editor.pressSequentially(String(i) + "xyz")
  }
  const results = await page.evaluate(() => {
    const changes: number[] = []
    const drafts = []
    for (let i = 0; i < 20; i++) {
      const start = performance.now()
      globalThis.__newChat.open(String(i))
      drafts.push(document.querySelector("textarea")!.value)
      changes.push(performance.now() - start)
    }
    const median = (ms: number[]) => ms.sort((a, b) => a - b)[Math.floor(ms.length / 2)]
    const commits = globalThis.__newChat.commits
    return { drafts, keys: commits.length, keyToCommitMs: median(commits), returnMs: median(changes) }
  })
  const after = await session.send("Runtime.getHeapUsage")
  t.diagnostic(JSON.stringify({ heapBefore: before.usedSize, heapAfter: after.usedSize, ...results }))
  assert.equal(await headingCount(), initialHeadings, "typing and switching between existing chats never builds the new task heading")
  assert.equal(results.keys, 90)
  assert.deepEqual(results.drafts, Array.from({ length: 20 }, (_, i) => i + "xyz"))
})
