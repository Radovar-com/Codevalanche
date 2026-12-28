import { addMergedComposerModules } from "../../../mergedComposerModules.mts"
import { addGeneratedContractModules } from "../../../generatedContractModules.mts"
import { buildCodevalancheSecretShapeBrowserModules } from "../../../codevalancheSecretShapeBrowserModules.mts"
import { buildCodevalancheChromiumBundle } from "../../../codevalancheChromiumComponentBundle.mts"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"

import ts from "typescript"

import { codevalancheSharedSurfaceStandIns } from "../../../codevalancheSharedSurfaceStandIns.mts"

/**
 * Aparat de montare (Chromium) al panoului REAL de chat (CodevalancheStudioChatPanel + compozitor + actiuni de trimitere + meniu slash +
 * context staged). Derivat din aparatul testului existent `tests/codevalanche-composer-fast-request-mounted.test.mts` (aceleasi stub-uri pentru
 * vecinii panoului), cu doua diferente: (1) intrarea (App) e a mea, deci pot schimba conversatia / modelul / contextul intre randari;
 * (2) modulele pot fi inlocuite din test (`extra.modules`). Doar citire pe produs; nimic nu se scrie in afara `tests/hunt/L2/`.
 */
const runtimeRequire = createRequire(import.meta.url)
const ROOT = process.cwd()

export async function buildPanelBundle(extra: { entry: string; modules?: Record<string, string> }): Promise<string> {
  const slashProbe = true
  const readRuntime = async (packageName: string, fileName: string) => {
    const root = path.dirname(runtimeRequire.resolve(`${packageName}/package.json`))
    return fs.readFile(path.join(root, "cjs", fileName), "utf8")
  }
  const [react, jsxRuntime, reactDom, reactDomClient, scheduler, panel, binding, capability, adapters] = await Promise.all([
    readRuntime("react", "react.development.js"),
    readRuntime("react", "react-jsx-runtime.development.js"),
    readRuntime("react-dom", "react-dom.development.js"),
    readRuntime("react-dom", "react-dom-client.development.js"),
    readRuntime("scheduler", "scheduler.development.js"),
    compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatPanel.tsx")),
    compile(path.join(ROOT, "app/studio/_components/codevalancheComposerFastModeBinding.ts")),
    compile(path.join(ROOT, "lib/ai/codevalancheComposerFastModeCapability.ts")),
    compile(path.join(ROOT, "lib/ai/codevalancheHarnessRuntimeAdapters.ts")),
  ])
  const emptyComponent = `const React = require("react"); const Empty = () => null;`
  const empty = (names: string[]) => `${emptyComponent} ${names.map((name) => `exports.${name} = Empty;`).join(" ")}`
  const modules: Record<string, string> = {
    ...codevalancheSharedSurfaceStandIns(),
    react,
    "react/jsx-runtime": jsxRuntime,
    "react-dom": reactDom,
    "react-dom/client": reactDomClient,
    scheduler,
    panel,
    "./transcript/transcriptTurnRowMemo": await compile(path.join(ROOT, "app/studio/_components/transcript/transcriptTurnRowMemo.ts")),
    "./codevalancheStudioErrors.ts": await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioErrors.ts")),
    // Service behavior has its own mounted fixtures; this legacy composer probe has no connected services.
    "./useConnectedServiceConversation": "exports.useConnectedServiceConversation = () => ({actions:[],available:[],failed:false});",
    "./ConnectedServiceConversation": empty(["ConnectedServiceConversation"]),
    "./codevalancheConnectedServiceCommands": await compile(path.join(ROOT, "app/studio/_components/codevalancheConnectedServiceCommands.ts")),
    "./codevalancheStudioComposerQuoteSources": await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerQuoteSources.ts")),
    "./codevalancheVoiceModeComposerDraft": await compile(path.join(ROOT, "app/studio/_components/codevalancheVoiceModeComposerDraft.ts")),
    "./useCodevalancheStudioVoiceReply": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioVoiceReply.ts")),
    "./codevalancheStudioRequestDrafts": await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioRequestDrafts.ts")),
    "@/lib/agent/codevalancheAgentStudioPendingApproval": `exports.listCodevalancheAgentStudioPendingApprovals = projection => projection?.pendingApproval ? [...(projection.olderPendingApprovals ?? []), projection.pendingApproval] : [];`,
    "./CodevalancheStudioChatTranscriptView": await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatTranscriptView.tsx")),
    "./CodevalancheStudioChatMessageView": await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatMessageView.tsx")),
    "./CodevalancheStudioComposerSurface": await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioComposerSurface.tsx")),
    "./CodevalancheStudioComposerEditorRowView": await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioComposerEditorRowView.tsx")),
    // This panel mounts outside AgentChatContainer and reads the default Stop context.
    "./containers/agentChatStopRunActions": "exports.AgentChatComposerStopContext = require('react').createContext(null);",
    "./CodevalancheStudioChatComposerView": await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatComposerView.tsx")),
    "./connectedBrowserBridge.ts": await compile(path.join(ROOT, "app/studio/_components/connectedBrowserBridge.ts")),
    "./CodevalancheConnectedBrowser": await compile(path.join(ROOT, "app/studio/_components/CodevalancheConnectedBrowser.tsx")),
    "./InlineChip": empty(["InlineChip"]),
    // W7-CONT-LOCAL: renders nothing until a cloud outage is announced (its own mounted test drives it).
    "./CodevalancheStudioContinueLocalOffer": empty(["CodevalancheStudioContinueLocalOffer"]),
    // Outside a coordinator workspace the transcript and composer read no coordinator surface.
    "./codevalancheStudioCoordinatorContext.tsx": "exports.useCodevalancheStudioCoordinator = () => null;",
    "./CodevalancheStudioAgentWindowCoordinator.tsx": "exports.useCodevalancheStudioAgentWindowCoordinator = () => null;",
    "./CodevalancheStudioAgentBands.tsx": empty(["CodevalancheStudioAgentBands"]),
    "./CodevalancheStudioCoordinatorNotices.tsx": empty(["CodevalancheStudioCoordinatorEmpty", "CodevalancheStudioCoordinatorFirstGoalNotice", "CodevalancheStudioCoordinatorFinishedBar", "CodevalancheStudioCoordinatorNoAi", "CodevalancheStudioCoordinatorWatchLine", "shouldShowCoordinatorGreeting"]),
    "./CodevalancheStudioCoordinatorActivity.tsx": empty(["CodevalancheStudioCoordinatorActivity"]),
    "./CodevalancheStudioCoordinatorWorkedLine.tsx": empty(["CodevalancheStudioCoordinatorWorkedLine"]),
    "./codevalancheStudioProjectKind.ts": "exports.useCodevalancheStudioProjectSetup = () => null;",
    "./CodevalancheStudioComposerStartPage": await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioComposerStartPage.tsx")),
    "./studioCreativeDock": await compile(path.join(ROOT, "app/studio/_components/studioCreativeDock.ts")),
    "./CodevalancheStudioConversationVideo": "exports.CodevalancheStudioConversationVideos = input => input.children ?? null;",
    "./CodevalancheStudioThreadNotStarted.tsx": "exports.CodevalancheStudioThreadNotStarted = input => input.children;",
    // Hands-free voice mode: the transcript and composer read the voice-mode live store and render its live
    // bubbles (both run for real, React only; with voice mode off they show nothing), and the editor row asks
    // the pure hands-free capability rule.
    "./codevalancheVoiceModeLive.ts": await compile(path.join(ROOT, "app/studio/_components/codevalancheVoiceModeLive.ts")),
    "./codevalancheVoiceModeContract.ts": await compile(path.join(ROOT, "app/studio/_components/codevalancheVoiceModeContract.ts")),
    "../../../lib/codevalanche/voice/codevalancheVoiceInterruption.ts": await compile(path.join(ROOT, "lib/codevalanche/voice/codevalancheVoiceInterruption.ts")),
    "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts": await compile(path.join(ROOT, "lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts")),
    "./codevalancheVoiceModeLive": "module.exports = require('./codevalancheVoiceModeLive.ts');",
    "./CodevalancheVoiceModeChat": await compile(path.join(ROOT, "app/studio/_components/CodevalancheVoiceModeChat.tsx")),
    "@/lib/codevalanche/voice/codevalancheVoiceHandsFreeCapability.ts": await compile(path.join(ROOT, "lib/codevalanche/voice/codevalancheVoiceHandsFreeCapability.ts")),
    // F1: the folder-trust gate runs for real; it only asks before a Claude Code run.
    "./useCodevalancheStudioClaudeSettingsTrust": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioClaudeSettingsTrust.ts")),
    "./containers/studioChatAttachmentModel": "module.exports = require('@/app/studio/_components/containers/studioChatAttachmentModel');",
    "./CodevalancheStudioNativePermissionPicker": "module.exports = require('@/app/studio/_components/CodevalancheStudioNativePermissionPicker');",
    "./CodevalancheStudioSlashCommandMenu": "module.exports = require('@/app/studio/_components/CodevalancheStudioSlashCommandMenu');",
    "./CodevalancheStudioGoalObjectiveDialog": "module.exports = require('@/app/studio/_components/CodevalancheStudioGoalObjectiveDialog');",
    "./CodevalancheStudioSkillsPicker": "module.exports = require('@/app/studio/_components/CodevalancheStudioSkillsPicker');",
    "./codevalancheStudioQueuedSteerAvailability": "module.exports = require('@/app/studio/_components/codevalancheStudioQueuedSteerAvailability');",
    "./codevalancheChatModelPolicy": "module.exports = require('@/app/studio/_components/codevalancheChatModelPolicy');",
    "./codevalancheStudioGoalObjectiveModel": "module.exports = require('@/app/studio/_components/codevalancheStudioGoalObjectiveModel');",
    "./codevalancheStudioProjectSwitchStatus": "module.exports = require('@/app/studio/_components/codevalancheStudioProjectSwitchStatus');",
    "./codevalancheStudioNavigationEvents": "module.exports = require('@/app/studio/_components/codevalancheStudioNavigationEvents');",
    "./CodevalancheStudioComposerEditorRow": await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioComposerEditorRow.tsx")),
    "./CodevalancheStudioComposerTextarea": await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioComposerTextarea.tsx")),
    "./useCodevalancheStudioComposerBootMilestones": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioComposerBootMilestones.ts")),
    "./codevalancheStudioComposerReferenceActions": await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerReferenceActions.ts")),
    "./useCodevalancheComposerVoiceSubmit": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheComposerVoiceSubmit.ts")),
    "./codevalancheComposerVoiceModel.ts": await compile(path.join(ROOT, "app/studio/_components/codevalancheComposerVoiceModel.ts")),
    "./useCodevalancheStudioComposerSubmitActions": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioComposerSubmitActions.ts")),
    // The composer's editor sizing, extracted from the submit actions (7 Oct 2026); one row beside Send since 10 Oct 2026.
    "./useCodevalancheStudioComposerEditorLayout": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioComposerEditorLayout.ts")),
    "./smartLargePaste": "module.exports = require('@/app/studio/_components/smartLargePaste');",
    "./codevalancheStudioComposerPasteModel": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerPasteModel');",
    "./codevalancheDesktopComposerShortcuts": "module.exports = require('@/app/studio/_components/codevalancheDesktopComposerShortcuts');",
    "./codevalancheStudioComposerFirstRun": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerFirstRun');",
    "./codevalancheComposerFastModeBinding": "module.exports = require('binding');",
    "./codevalancheStudioTasksHome": "module.exports = require('@/app/studio/_components/codevalancheStudioTasksHome');",
    "./codevalancheStudioSidebarOrganizerModel": "module.exports = require('@/app/studio/_components/codevalancheStudioSidebarOrganizerModel');",
    "./codevalancheStudioComposerTriggerModel": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerTriggerModel');",
    "./codevalancheStudioComposerQuoteModel": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerQuoteModel');",
    "./boot/CodevalancheStudioFirstSurfaceReadiness.tsx": "module.exports = require('@/app/studio/_components/boot/CodevalancheStudioFirstSurfaceReadiness.tsx');",
    "./boot/codevalancheStudioComposerBootFocus.ts": "module.exports = require('@/app/studio/_components/boot/codevalancheStudioComposerBootFocus.ts');",
    "./CodevalancheStudioChatTimeline": "module.exports = require('@/app/studio/_components/CodevalancheStudioChatTimeline');",
    "./transcript/CodevalancheStudioTranscriptCollapsedHistory": "module.exports = require('@/app/studio/_components/transcript/CodevalancheStudioTranscriptCollapsedHistory');",
    "./transcript/useCodevalancheTranscriptWindow.ts": "module.exports = require('@/app/studio/_components/transcript/useCodevalancheTranscriptWindow.ts');",
    "./transcript/timelineRowModel": "module.exports = require('@/app/studio/_components/transcript/timelineRowModel');",
    "./CodevalancheStudioDeferredChatTranscriptMount": "module.exports = require('@/app/studio/_components/CodevalancheStudioDeferredChatTranscriptMount');",
    "./codevalancheStudioModelPickerGroups": "module.exports = require('@/app/studio/_components/codevalancheStudioModelPickerGroups');",
    "./codevalancheStudioComposerReferenceModel": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerReferenceModel');",
    binding,
    capability,
    adapters,
    "./codevalancheHarnessRuntimeAdapterObserver.ts": await compile(path.join(ROOT, "lib/ai/codevalancheHarnessRuntimeAdapterObserver.ts")),
    "./codevalancheHarnessRuntimeAdapterMetadata.ts": await compile(path.join(ROOT, "lib/ai/codevalancheHarnessRuntimeAdapterMetadata.ts")),
    "../desktop/codevalancheCliLiveInputObserver.ts": await compile(path.join(ROOT, "lib/desktop/codevalancheCliLiveInputObserver.ts")),
    // Both the panel and the real slash-command module import this exact port.
    // Keep the production accent/Unicode folding rule, rather than an identity stub.
    "../../../lib/codevalanche/workspace/workspaceConversationSearchText.ts":
      await compile(path.join(ROOT, "lib/codevalanche/workspace/workspaceConversationSearchText.ts")),
    "@/app/studio/_components/codevalancheComposerFastModeBinding": "module.exports = require('binding');",
    "@/lib/ai/codevalancheComposerFastModeCapability": "module.exports = require('capability');",
    "../../../lib/ai/codevalancheComposerFastModeCapability.ts": "module.exports = require('capability');",
    "../../../lib/ai/codevalancheHarnessRuntimeAdapters.ts": "module.exports = require('adapters');",
    // Connections: the model controls tell an Automatic (agent_default) choice apart with the real
    // contracts predicate; the module's only import is the dependency-free provider identity table.
    "../../../lib/ai/codevalancheProviderContracts.ts": await compile(path.join(ROOT, "lib/ai/codevalancheProviderContracts.ts")),
    "./providerIdentity.ts": await compile(path.join(ROOT, "lib/ai/providerIdentity.ts")),
    // Connections: the panel asks whether a captured run choice (`selectedChatRunModelChoice`) is still
    // offered by the configured-connection inventory. The real owner pulls zod, the ACP auth policy and
    // the dedicated-agent artifact rules; no mount here captures a run choice, so reaching it is a fixture
    // error rather than a silent answer.
    "./containers/agentChatNativeDefaultSelection.ts": `
      exports.isAgentChatRunChoiceAvailable = () => { throw new Error("mounted panel fixture: selectedChatRunModelChoice is not exercised here"); };
    `,
    "../../../lib/ai/codevalancheHarnessRegistry.ts": `
      exports.findCodevalancheHarness = (id) => id === "codex" || id === "claude-code" ? { id } : null;
    `,
    "@/lib/localization/codevalancheStudioLocalization": `
      exports.translateCodevalancheStudio = (key) => key;
      // The panel calls this hook unconditionally to localize transcript
      // bodies at render. A translator that has nothing makes every
      // localized lookup fall back to the English literal, which is what
      // this harness asserts against.
      exports.useCodevalancheStudioLocalization = () => ({ translator: { has: () => false, t: (key) => key } });
      exports.translateCodevalancheStudioMessage = (message) => message.key; // Lot G — G1 (UI-14)
    `,
    "@/lib/localization/codevalancheRunStatusCopy": "exports.localizeCodevalancheRunStatusBody = (body) => body;",
    "next/navigation": "exports.useRouter = () => ({ push() {} });",
    // A lazily loaded component draws nothing here, but marks its place: a hidden element naming the module, so a
    // test can tell where it would be (the run's live status, for the order of what is drawn around it).
    "next/dynamic": `
      const React = require("react");
      module.exports = (loader) => {
        const name = (/require\\(["']([^"']+)["']\\)/.exec(String(loader)) || [])[1] || "";
        return () => React.createElement("span", { hidden: true, "data-codevalanche-dynamic": name });
      };
    `,
    "lucide-react": `
      const React = require("react"); const Icon = (props) => React.createElement("span", props);
      for (const name of ["ArrowDown", "CornerDownLeft", "Sparkles", "Square"]) exports[name] = Icon;
    `,
    "@/app/_components/Spinner": empty(["Spinner"]),
    "@/components/ui/button": `
      const React = require("react");
      exports.Button = React.forwardRef((props, ref) => React.createElement("button", {
        ref, type: props.type || "button", disabled: props.disabled, onClick: props.onClick,
        "aria-label": props["aria-label"], "data-follow-up-outcome": props["data-follow-up-outcome"],
      }, props.children));
    `,
    "@/components/ui/textarea": `
      const React = require("react");
      exports.Textarea = React.forwardRef((props, ref) => {
        globalThis.__fastTextareaRenders = (globalThis.__fastTextareaRenders || 0) + 1;
        return React.createElement("textarea", { ...props, ref });
      });
    `,
    "@/app/studio/_components/chatTimelineModel": "exports.isAgentRunRepresentedInConversation = () => false;",
    // Lot G — G1 (UI-14): the project switch status; no switch in this harness.
    "@/app/studio/_components/codevalancheStudioProjectSwitchStatus": "exports.describeCodevalancheStudioProjectSwitch = () => null;",
    // Lot G — G1 (UI-14 part 2): the failure sentence module (not reached here).
    "@/app/studio/_components/codevalancheStudioFailureMessage": "exports.formatCodevalancheStudioFailure = (key) => key; exports.readCodevalancheStudioFailureReason = () => null;",
    "@/app/studio/_components/smartLargePaste": "exports.buildStudioLargePasteFileIdentity = () => ({ fileName: 'paste.txt' });",
    "@/app/studio/_components/codevalancheStudioComposerPasteModel": `
      exports.buildStudioComposerPasteHandle = () => null; exports.decideStudioComposerPaste = () => ({ kind: "inline" });
    `,
    "@/app/studio/_components/codevalancheStudioComposerTriggerModel": `
      exports.buildStudioComposerTriggerTokenKey = () => ""; exports.insertStudioComposerTrigger = () => ({ value: "", cursor: 0 });
      exports.replaceStudioComposerTriggerToken = () => ({ value: "", cursor: 0 }); exports.resolveStudioComposerReferenceTriggerAt = () => null;
    `,
    "@/app/studio/_components/codevalancheStudioComposerReferenceModel": `
      exports.formatStudioComposerReference = () => ""; exports.formatStudioComposerReferenceRefusalNotice = () => "";
      exports.parseStudioComposerReference = () => ({ ok: false, refusal: { kind: "invalid" } });
    `,
    "@/app/studio/_components/codevalancheStudioComposerQuoteModel": "exports.revalidateStudioComposerQuoteReferences = () => ({ valid: [], stale: [] });",
    // The composer's one submit rule, and the two readiness answers it is
    // handed (audit 2026-09-11 #2/#14/#20). This mount is about Fast mode, so
    // each stands in with the permissive answer: a runnable model, a harness
    // with no reference-delivery claim, and the real list of conditions.
    "@/app/studio/_components/codevalancheStudioComposerSubmitGate":
      await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerSubmitGate.ts")),
    // Lane B1 (R3 F4/F7): the one-press-send token and the no-model notice rule.
    // Dependency-free, so it compiles in real; neither fires in this mount (a
    // model is selected and no token is armed).
    "@/app/studio/_components/codevalancheStudioComposerFirstRun":
      await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerFirstRun.ts")),
    "@/app/studio/_components/codevalancheStudioNavigationEvents":
      await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioNavigationEvents.ts")),
    "./codevalancheStudioNavigationEvents.ts":
      "module.exports = require('@/app/studio/_components/codevalancheStudioNavigationEvents');",
    "@/lib/ai/codevalancheNativePermission.ts":
      await compile(path.join(ROOT, "lib/ai/codevalancheNativePermission.ts")),
    // bffe39e55 made the submit gate reach the same module by RELATIVE specifier.
    // The bundle resolves ids by exact string, so it needs both spellings — and
    // both must be the one instance, or the gate would read a second copy.
    "../../../lib/ai/codevalancheNativePermission.ts":
      "module.exports = require('@/lib/ai/codevalancheNativePermission.ts');",
    // Catalog discovery is not performed in this mount; the real profile
    // normalizer and shared admission/readiness rule above still execute.
    "./codevalancheHarnessRegistry.ts": "module.exports = {};",
    "./codevalancheProviderContracts.ts": "module.exports = {};",
    "./providers/zcodeNativeModeContract.ts": "exports.CODEVALANCHE_ZCODE_NATIVE_MODES = [];",
    "@/app/studio/_components/codevalancheStudioComposerModelReadiness": `
      exports.resolveCodevalancheStudioComposerModelReadiness = ({ option }) =>
        ({ runnable: Boolean(option), reason: null });
    `,
    // R3 F4 (restored 4 Oct 2026): the no-model notice composes the two resolvers
    // above, so the real module runs against the same stubs.
    "./codevalancheStudioNoAiSignal": "exports.usePublishCodevalancheStudioNoAi = () => {};",
    "./codevalancheStudioComposerNoModelNotice": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerNoModelNotice');",
    // Connections: the panel's composer model state (captured harness -> permission readiness -> Send
    // refusal reason) runs for real; only the notice above keeps its permissive fixture answer.
    "noModelNoticeReal": await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerNoModelNotice.ts")),
    "./codevalancheStudioResolvedModelSelection": "module.exports = require('@/app/studio/_components/codevalancheStudioResolvedModelSelection');",
    "./codevalancheStudioComposerSubmitGate": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerSubmitGate');",
    "./codevalancheStudioComposerSubmitGate.ts": "module.exports = require('@/app/studio/_components/codevalancheStudioComposerSubmitGate');",
    "@/app/studio/_components/codevalancheStudioComposerNoModelNotice": `
      exports.resolveCodevalancheStudioPanelModelReason = (...args) => require("noModelNoticeReal").resolveCodevalancheStudioPanelModelReason(...args);
      exports.resolveCodevalancheStudioPanelComposerModelState = (...args) => require("noModelNoticeReal").resolveCodevalancheStudioPanelComposerModelState(...args);
      const { resolveCodevalancheStudioComposerNoModelNotice } = require("@/app/studio/_components/codevalancheStudioComposerFirstRun");
      const { resolveCodevalancheStudioModelSelection } = require("@/app/studio/_components/codevalancheStudioResolvedModelSelection");
      exports.resolveCodevalancheStudioPanelNoModelNotice = (input) => {
        const hasSelectedModel = Boolean(input.selectedChatModel?.id ?? input.selectedChatModelId);
        return resolveCodevalancheStudioComposerNoModelNotice({
          readOnly: Boolean(input.readOnlyReason),
          loading: input.chatModelsStatus !== "live" && input.chatModelsStatus !== "mixed",
          hasSelectedModel,
          anyRunnable: hasSelectedModel || (input.orderedChatModelOptions ?? []).some((option) =>
            resolveCodevalancheStudioModelSelection({ requestedModelId: option.id, options: [option], connections: input.providerConnections ?? null }).runnable),
        });
      };
    `,
    // Lot 4 (4B.3): the panel resolves ONE selection through this instead of
    // calling the readiness rule itself; the permissive answer is the same.
    "@/app/studio/_components/codevalancheStudioResolvedModelSelection": `
      exports.resolveCodevalancheStudioModelSelection = ({ requestedModelId, options }) => {
        const option = options.find((candidate) => candidate.id === requestedModelId) ?? null;
        return { runnable: Boolean(option), reason: null, option, modelId: option ? option.id : null, harnessId: null, connectionId: null };
      };
    `,
    // Lot 3b: the transcript window. Nothing here is long enough to window, so
    // the split renders every turn and the collapsed-history strip stays empty.
    "@/app/studio/_components/transcript/visibleWindow.ts": `
      exports.splitCodevalancheTranscriptTurns = (turns, window) => ({ collapsed: [], rendered: [...turns] });
    `,
    "@/app/studio/_components/transcript/useCodevalancheTranscriptWindow.ts": `
      exports.useCodevalancheTranscriptWindow = () => ({ window: { windowed: false, renderedFrom: 0 }, showEarlier: () => {}, showAll: () => {} });
    `,
    "@/app/studio/_components/transcript/CodevalancheStudioTranscriptCollapsedHistory":
      "exports.CodevalancheStudioTranscriptCollapsedHistory = () => null;",
    "@/app/studio/_components/codevalancheStudioComposerReferenceDelivery": `
      exports.CODEVALANCHE_STUDIO_COMPOSER_REFERENCE_DELIVERY_REFUSAL = "references are not deliverable";
      exports.harnessDeclaresNativeComposerReferenceDelivery = () => false;
    `,
    "@/app/studio/_components/containers/studioChatAttachmentModel": "exports.buildStudioLargePasteRecoveryPrompt = (left, right) => left + right;",
    "@/app/studio/_components/codevalancheDesktopComposerShortcuts": await compile(path.join(ROOT, "app/studio/_components/codevalancheDesktopComposerShortcuts.ts")),
    "../../../lib/ui/keyboard-keymap.ts": await compile(path.join(ROOT, "lib/ui/keyboard-keymap.ts")),
    "../../../lib/ui/keyboard-shortcuts.ts": await compile(path.join(ROOT, "lib/ui/keyboard-shortcuts.ts")),
    "./keyboard-shortcut-catalog.ts": await compile(path.join(ROOT, "lib/ui/keyboard-shortcut-catalog.ts")),
    "@/lib/ui/keyboard-surface-context.ts": await compile(path.join(ROOT, "lib/ui/keyboard-surface-context.ts")),
    "./keyboard-keymap.ts": "module.exports = require('../../../lib/ui/keyboard-keymap.ts');",
    "./codevalancheComposerLiveDictationOverlay.ts": await compile(path.join(ROOT, "app/studio/_components/codevalancheComposerLiveDictationOverlay.ts")),
    "./keyboard-shortcuts.ts": "module.exports = require('../../../lib/ui/keyboard-shortcuts.ts');",
    "@/app/studio/_components/CodevalancheStudioModelPicker": empty(["CodevalancheStudioModelPicker"]),
    "./CodevalancheStudioRunOnPicker": `${empty(["CodevalancheStudioRunOnPicker"])} exports.useCodevalancheStudioRunOn = () => ({ available: false, runOn: "thisPc", pcs: [] }); exports.useCodevalancheStudioRunOnSubmit = (input) => input.submitHere;`,
    "@/app/studio/_components/CodevalancheStudioEffortPicker": `
      const React = require("react");
      exports.CodevalancheStudioEffortPicker = (props) => props.fastMode?.available
        ? React.createElement("button", { type: "button", "data-testid": "mounted-fast-toggle", onClick: () => props.onFastModeChange(!props.fastModeEnabled) }, props.fastModeEnabled ? "Fast on" : "Fast off")
        : null;
    `,
    "@/app/studio/_components/CodevalancheStudioNativePermissionPicker": empty(["CodevalancheStudioNativePermissionPicker"]),
    "@/app/studio/_components/codevalancheChatModelPolicy": `
      exports.getChatModelDefaultIntelligence = () => "medium";
      exports.CODEVALANCHE_CHAT_MODEL_AUTO_ID = "auto";
      exports.toCodevalancheChatModelPolicyOption = (model) => ({ ...model, defaultReasoningEffort: "medium" });
      exports.getChatModelAvailableIntelligence = () => ["low", "medium", "high"];
    `,
    "@/app/studio/_components/codevalancheStudioModelPickerGroups": "exports.getCodevalancheStudioModelDriverId = (model) => model.provider; exports.getCodevalancheStudioShownModelBrandDriverId = (input) => input.selectedModel?.provider ?? input.choice?.driverId ?? null;",
    "@/app/studio/_components/CodevalancheStudioSlashCommandMenu": empty(["CodevalancheStudioSlashCommandMenu"]),
    "@/app/studio/_components/CodevalancheStudioGoalCard": empty(["CodevalancheStudioGoalCard"]),
    // Lane L2-C: the goal dialog the + menu opens, and its mode rule.
    "@/app/studio/_components/CodevalancheStudioGoalObjectiveDialog": empty(["CodevalancheStudioGoalObjectiveDialog"]),
    "@/app/studio/_components/codevalancheStudioGoalObjectiveModel":
      "exports.resolveCodevalancheStudioGoalDialogMode = (goal) => goal && goal.status === 'active' ? 'change' : 'set';",
    "@/app/studio/_components/CodevalancheStudioUsageLimitBanner": empty(["CodevalancheStudioUsageLimitBanner"]),
    "@/app/studio/_components/CodevalancheStudioChatTimeline": empty(["ChatMessage"]),
    // This fixture has no transcript turns; its Fast request still imports the
    // pure row adapter, so keep the unrelated row surface inert here.
    "./transcript/CodevalancheStudioTranscriptTurnRows": "exports.CodevalancheStudioTranscriptTurnRows = () => null;",
    "./CodevalancheStudioComposerBannerStack": empty(["CodevalancheStudioComposerBannerStack"]),
    "./CodevalancheStudioComposerModelControls":
      await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioComposerModelControls.tsx")),
    "./useCodevalancheComposerProjectContext":
      await compile(path.join(ROOT, "app/studio/_components/useCodevalancheComposerProjectContext.ts")),
    "./useCodevalancheChatAttachmentPreview":
      await compile(path.join(ROOT, "app/studio/_components/useCodevalancheChatAttachmentPreview.ts")),
    "./codevalancheStudioFailureMessage":
      "module.exports = require('@/app/studio/_components/codevalancheStudioFailureMessage');",
    "@/app/studio/_components/transcript/timelineRowModel": "exports.deriveTranscriptRows = () => []; exports.planTranscriptForkPresentation = () => ({ dividers: new Map(), labels: new Map() });",
    "@/app/studio/_components/CodevalancheStudioDeferredChatTranscriptMount": empty(["CodevalancheStudioDeferredChatTranscriptMount"]),
    "@/app/studio/_components/ContextWindowMeter": empty(["ContextWindowMeter"]),
    "@/lib/ui/interaction-styles": "exports.PLATFORM_ICON_MD_CLASS = '';",
    // The conversation's class constants (16 Nov 2026), compiled from the real file: they import nothing of their own.
    "@/lib/ui/conversation-styles": await compile(path.join(ROOT, "lib/ui/conversation-styles.ts")),
    "@/lib/ui/codevalanche-appearance-density.ts": "exports.codevalancheDensityScale = () => 1;",
    "@/lib/ui/codevalancheAppearanceRuntime.ts": "exports.useCodevalancheAppearance = () => ({ state: { uiDensity: 'comfortable' } });",
    "@/lib/ui/codevalancheKeymapRuntime.ts": "exports.useCodevalancheKeymap = () => ({});",
    "@/lib/ui/keyboard-keymap.ts": "module.exports = require('../../../lib/ui/keyboard-keymap.ts');",
    "@/lib/codevalanche/workspace/workspaceConversationTypes.ts": `
      exports.DRAFT_WORKSPACE_CONVERSATION_ID = "draft"; exports.isDraftWorkspaceConversationId = (id) => id === "draft";
    `,
    "@/app/studio/_components/codevalancheStudioSidebarOrganizerModel": `
      exports.readCodevalancheStudioSidebarOrganizerState = () => ({ tasksHomeWorkspaceId: null }); exports.resolveTasksHomeWorkspace = () => null;
    `,
    "@/app/studio/_components/codevalancheStudioTasksHome": "exports.ensureCodevalancheStudioTasksHomeWorkspaceId = async () => 'tasks';",
    "@/lib/desktop/codevalancheDesktopModeClient": `
      exports.pickCodevalancheDesktopWorkspaceFolderFromGlobal = async () => null; exports.readCodevalancheDesktopModeFromGlobal = () => ({ enabled: true });
    `,
    // Capture the actual mounted emitter without a native shell or credentials.
    "@/lib/desktop/codevalancheDesktopBootMilestoneClient.ts":
      "globalThis.__bootSamples = []; exports.reportCodevalancheDesktopBootMilestone = (event, extra) => { globalThis.__bootSamples.push({ event, extra }); return true; };",
    "@/lib/desktop/codevalancheDesktopBootRequestTiming.ts":
      await compile(path.join(ROOT, "lib/desktop/codevalancheDesktopBootRequestTiming.ts")),
    // a58e8257f: the panel tells the SIDECAR the boot is over from the same
    // commit that reports the milestone above. The real module is dependency-free
    // and documented to swallow its own `fetch` failure, so this mount runs it.
    "@/lib/desktop/codevalancheDesktopStudioInteractiveClient.ts":
      await compile(path.join(ROOT, "lib/desktop/codevalancheDesktopStudioInteractiveClient.ts")),
    // No layout gate is mounted here. Use the real boot predicates so new
    // diagnostics are also exercised by this mounted composer regression.
    "@/app/studio/_components/boot/CodevalancheStudioFirstSurfaceReadiness.tsx":
      "exports.useCodevalancheStudioFirstSurfaceReadiness = () => ({ identityAdmitted: true, interactive: true, revealed: true });",
    "@/app/studio/_components/boot/codevalancheStudioComposerBootFocus.ts":
      await compile(path.join(ROOT, "app/studio/_components/boot/codevalancheStudioComposerBootFocus.ts")),
    "@/app/studio/_components/CodevalancheStudioSkillsPicker": empty(["CodevalancheStudioSelectedSkillChips"]),
    "@/app/studio/_components/CodevalancheStudioSkillsPickerModel": `
      exports.EMPTY_CODEVALANCHE_STUDIO_SKILL_CATALOG = { providerId: null, harnessId: null, skills: [] };
      exports.fetchCodevalancheStudioSkillCatalog = async () => exports.EMPTY_CODEVALANCHE_STUDIO_SKILL_CATALOG;
      exports.buildCodevalancheStudioSkillSelection = () => null; exports.toggleCodevalancheStudioSkillSelection = () => [];
    `,
    "./codevalancheStudioChatClipboard": "exports.extractClipboardAttachmentFiles = () => []; exports.normalizeClipboardAttachmentFiles = (files) => files;",
    // sidebar-ux (D24): the legacy Romanian failure lines are mapped at render time; the Fast
    // request path never reads them, so the map is stubbed like every other panel neighbour.
    "./codevalancheStudioLegacyRunStatusCopy": "exports.isCodevalancheStudioRuntimeWrittenTranscriptEntry = () => false; exports.retranslateCodevalancheStudioLegacyRunStatusCopy = (value) => value;",
    // accessibility / voice-mode / steering-queue / journal-fuzzer lanes added these panel neighbours;
    // none of them takes part in the Fast request path, so they are stubbed like the rest.
    "./CodevalancheStudioRunStatusAnnouncer": empty(["CodevalancheStudioRunStatusAnnouncer"]),
    "./CodevalancheComposerVoiceMode": empty(["CodevalancheComposerVoiceMode"]),
    "./codevalancheStudioComposerFollowUpNoticeModel": "exports.buildCodevalancheStudioComposerFollowUpNotice = () => null;",
    // #159: the panel counts the follow-up list by the list's own rule; no queue on the Fast request path.
    "./codevalancheStudioComposerFollowUpQueueModel": "exports.selectStudioComposerFollowUpListedRows = (queue) => queue.slice(); exports.selectStudioQueuedRowsNotYetInConversation = (rows) => rows.slice();",
    "./containers/studioChatModelRouting": "exports.supportsStudioChatAttachmentsModel = () => true;",
    // "Run on" another PC (18 Dec 2026): no other PC here, so the form submits as it is.
    "./CodevalancheStudioRunOnPicker": "exports.CodevalancheStudioRunOnPicker = () => null; exports.useCodevalancheStudioRunOn = () => ({ available: false, runOn: 'thisPc', pcs: [] }); exports.useCodevalancheStudioRunOnSubmit = ({ submitHere }) => (event) => { void submitHere(event) };",
    // Emoji reactions (22 Dec 2026) are read and drawn by their own mounted test; here the transcript passes through.
    "./CodevalancheStudioMessageReactions": "exports.CodevalancheStudioMessageReactionsProvider = ({ children }) => children;",
    "./codevalancheResponseTimelineModel": "exports.hasCodevalancheTerminalVerdictInTranscript = () => false;",
    "./codevalancheStudioSlashCommands": `
      exports.detectCodevalancheStudioSlashCommandTrigger = () => null; exports.filterCodevalancheStudioSlashCommands = () => [];
      exports.moveCodevalancheStudioSlashCommandSelection = (index) => index; exports.normalizeCodevalancheStudioHarnessSlashCommands = () => [];
      exports.replaceCodevalancheStudioSlashCommandToken = () => ({ value: "", cursor: 0 });

      exports.resolveCodevalancheStudioSlashCommandAffordance = () => ({ state: "disabled", disabledReason: { key: "studio.composer.slashCommandsSelectProject" } });
      exports.resolveCodevalancheStudioNewTaskPlaceholderKey = () => "studio.core.askCodevalancheAnything";
    `,
    // Q64/Q63 (lane QA3): the composer's file picker route; not on the Fast request path.
    "./codevalancheStudioComposerAttachmentPicker": "exports.isCodevalancheStudioComposerAttachShortcut = () => false; exports.openCodevalancheStudioComposerAttachmentPicker = async () => 'html-input';",
    "@/lib/desktop/chat/codevalancheDesktopAttachmentPickerClient": "exports.readCodevalancheDesktopAttachmentPickerBridge = () => null;",
    "./codevalancheStudioChatPanelShared": `
      exports.STUDIO_ROUND_ICON_BUTTON_CLASS = ""; exports.CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS = "";
      exports.CHAT_INPUT_MIN_ROWS = 1; exports.CODEVALANCHE_STUDIO_SLASH_COMMAND_MENU_ID = "slash-menu";
      exports.formatComposerWorkspaceNameFromPath = () => "Workspace";
    `,
    // The companion is decoration mounted inside the composer form; this
    // bundle is about the Fast parameter, so it renders nothing here.
    "./CodevalancheStudioCompanionMount": empty(["CodevalancheStudioCompanionMount"]),
    // The mid-run pick note (owner, 14 Oct 2026): not on the Fast request path; mounted in its own suite.
    "./CodevalancheStudioComposerLiveSettingNote": empty(["CodevalancheStudioComposerLiveSettingNote"]),
    "./CodevalancheStudioChatAttachmentPreviewDialog": empty(["CodevalancheStudioChatAttachmentPreviewDialog"]),
    "./CodevalancheStudioChatComposerAttachments": empty(["CodevalancheStudioChatPendingAttachments", "CodevalancheStudioComposerAddMenu", "CodevalancheStudioComposerReferenceChips", "CodevalancheStudioComposerReferenceMenu"]),
    "./CodevalancheStudioChatProjectContextPicker": empty(["CodevalancheStudioChatProjectContextPicker"]),
    "./CodevalancheStudioComposerEnvironmentPicker": empty(["CodevalancheStudioComposerEnvironmentPicker"]),
    "./CodevalancheStudioRunOnPicker": `${empty(["CodevalancheStudioRunOnPicker"])} exports.useCodevalancheStudioRunOn = () => ({ available: false, runOn: "thisPc", pcs: [] }); exports.useCodevalancheStudioRunOnSubmit = (_input, submitHere) => (event) => { void submitHere(event); };`,
    "./codevalancheStudioProjectPickerModel": "exports.codevalancheProjectNameFromPath = () => 'Project'; exports.normalizeCodevalancheProjectPath = (value) => value;",
    "./CodevalancheComposerVoiceRecorder": empty(["CodevalancheComposerVoiceRecorder"]),
    // The hook's contract includes the voice-mode preferences the composer reads
    // (voice dialogue gate); the stub returns the product defaults: off.
    // Favorites read Settings over HTTP; this suite has none, so the picker opens on the native catalog.
    "./useCodevalancheModelFavorites": "exports.useCodevalancheModelFavorites = () => ({ version: 1, items: [] });",
    "./useCodevalancheModelFavoritesToggle": "exports.useCodevalancheModelFavoritesToggle=()=>async()=>\"failed\";",
    "./useCodevalancheComposerVoiceDictation": "exports.useCodevalancheComposerVoiceDictation = () => ({ engine: null, transcribe: async () => '', voiceModePreferences: { voiceURI: null, rate: 1, turnEndSilenceMs: 900, muted: false, bargeIn: true } });",
    "./useCodevalancheStudioComposerFooterLayout": `
      const React = require("react"); exports.useCodevalancheStudioComposerFooterLayout = () => ({ composerFormRef: React.useRef(null), composerFooterLayout: "wide" });
    `,
    "./codevalancheStudioComposerBannerStackModel": "exports.buildCodevalancheStudioComposerBannerStack = () => [];",
    // Queued-row Steer availability (lane MB, 24 Sep 2026): not on the Fast request path.
    "@/app/studio/_components/codevalancheStudioQueuedSteerAvailability": "exports.buildCodevalancheStudioQueuedSteerPanelProps = () => ({ canSteerQueuedPrompt: false, queuedSteerDisabledReason: null });",
    "./CodevalancheStudioRunPlanHud": empty(["CodevalancheStudioRunPlanHud"]),
    "./codevalancheStudioRunPlanHudModel": "exports.buildCodevalancheStudioRunPlanHud = () => ({ visible: false });",
    "@/lib/agent/codevalancheConversationTasks.ts": "exports.selectShownCodevalancheConversationTasks = () => null;",
    "./codevalancheStudioChatPanelModel": `
      exports.ATTACHMENT_PREVIEW_MAX_ZOOM = 3; exports.ATTACHMENT_PREVIEW_MIN_ZOOM = 0.5; exports.ATTACHMENT_PREVIEW_ZOOM_STEP = 0.25;
      exports.buildChatMessageAttachments = () => []; exports.formatLatestAgentRunChatBody = () => "";
      exports.isReadableCodevalancheDesktopAssistantConversationEntry = () => false; exports.isVisibleChatConversationEntry = () => true;
      exports.isVisibleStudioChatLocalEntry = () => true; exports.projectCodevalancheStudioChangedFileEvidence = () => null;
      exports.resolveCodevalancheStudioComposerAttachmentAffordance = () => ({ disabledReason: null });
    `,
    "./containers/studioChatModelRouting.ts": "exports.supportsStudioChatAttachmentsModel = () => false;",
    // 97a76382a: the live Send button and the live Enter path share one admission rule. It is a
    // dependency-free predicate, so the real module runs; leaving it unmapped took every mount down.
    "./containers/agentChatComposerAdmission": await compile(path.join(ROOT, "app/studio/_components/containers/agentChatComposerAdmission.ts")),
    // The composer registers its blocking slot through a React context (react only); the real
    // module runs and the unowned default is what a mount with no provider gets.
    "./containers/agentChatBlockingSlot": await compile(path.join(ROOT, "app/studio/_components/containers/agentChatBlockingSlot.tsx")),
    // The submit actions read the first-run authority generation; no first-run guide is mounted in
    // this harness, so the generation is "none" (a null generation never matches a stored token).
    "./onboarding/useCodevalancheFirstRunComposerBinding.ts": "exports.useCodevalancheFirstRunAuthorityGeneration = () => null; exports.readCodevalancheFirstRunComposerToken = () => null; exports.useCodevalancheFirstRunComposerBinding = () => undefined;",
    // Compile the real pure key owner without loading the unrelated conversation reducer.
    "./containers/studioConversationChatState": await compile(path.join(ROOT, "app/studio/_components/containers/studioConversationChatState.ts"), "buildStudioChatConversationKey"),
    "./containers/codevalancheStudioConversationProjection": await compile(path.join(ROOT, "app/studio/_components/containers/codevalancheStudioConversationProjection.ts")),
    "./useCodevalancheStudioStablePendingPromptEntry": await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioStablePendingPromptEntry.ts")),
    "@/app/studio/_components/transcript/useCodevalancheStudioTranscriptTurnSplit.ts": await compile(path.join(ROOT, "app/studio/_components/transcript/useCodevalancheStudioTranscriptTurnSplit.ts")),
    "./codevalancheDesktopAgentRunStorage.ts": await compile(path.join(ROOT, "app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts")),
    // Item 2: the projection and the panel read the steer pieces of an answer.
    "./codevalancheStudioSteerSegments.ts": await compile(path.join(ROOT, "app/studio/_components/containers/codevalancheStudioSteerSegments.ts")),
    "./containers/codevalancheStudioSteerSegments": await compile(path.join(ROOT, "app/studio/_components/containers/codevalancheStudioSteerSegments.ts")),
    "../../../../lib/ui/codevalancheRenamedWebStorage.ts": await compile(path.join(ROOT, "lib/ui/codevalancheRenamedWebStorage.ts")),
    // The one run status table the run storage reads (pure data, type-only imports).
    "../../../../lib/agent/codevalancheAgentRunStatusTable.ts": await compile(path.join(ROOT, "lib/agent/codevalancheAgentRunStatusTable.ts")),
    "./CodevalancheStudioChatCoordinationPanels": `
      exports.COMPOSER_SURFACE_BOTTOM_RADIUS_CLASS = "rounded-bottom"; exports.COMPOSER_SURFACE_RADIUS_CLASS = "rounded";
    `,
    "./codevalancheStudioAgentActivityVisibility": "exports.hasCodevalancheStudioAgentActivityToShow = () => false;",
    // The panel opens the boot's request budget when it reports
    // `studio.interactive`. Nothing in this suite boots, so the barrier is a
    // no-op here; it is listed because an unmapped require takes the page down.
    "@/lib/ui/codevalancheStudioBackgroundReads": "exports.admitCodevalancheStudioBootBackgroundReads = () => {};",
    entry: extra.entry,
  }
  modules["@/lib/codevalanche/workspace/workspaceExecutionContext"] = await compile(path.join(ROOT, "lib/codevalanche/workspace/workspaceExecutionContext.ts"))
  // Since 5 Dec 2026 the harness commands client builds its addresses from the generated route catalog (5e0756e076).
  modules["./transcript/codevalancheTranscriptChangedFilesPlacement.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/transcript/codevalancheTranscriptChangedFilesPlacement.ts"))
  modules["./codevalancheStudioProjectSidebarGroupsModel.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioProjectSidebarGroupsModel.ts"))
  modules["./codevalancheStudioAppOwnFolder.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioAppOwnFolder.ts"))
  modules["./codevalancheStudioProjectSidebarGroupsModel.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioProjectSidebarGroupsModel.ts"))
  modules["@/lib/client-runtime/codevalancheRouteRequest"] ??= "module.exports = require('../../../lib/client-runtime/codevalancheRouteRequest.ts');"
  modules["../../../../lib/client-runtime/codevalancheRouteRequest.ts"] ??= await compile(path.join(ROOT, "lib/client-runtime/codevalancheRouteRequest.ts"))
  modules["./codevalancheStudioPageHeartbeatModel.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioPageHeartbeatModel.ts"))
  modules["@/lib/codevalanche/session/codevalancheWelcomeScreenVisibility.ts"] ??= await compile(path.join(ROOT, "lib/codevalanche/session/codevalancheWelcomeScreenVisibility.ts"))
  modules["../../../core/readExactSerializableRecord.ts"] = await compile(path.join(ROOT, "lib/core/readExactSerializableRecord.ts"))
  modules["@/lib/desktop/codevalancheDesktopHarnessCommandsClient"] = await compile(path.join(ROOT, "lib/desktop/codevalancheDesktopHarnessCommandsClient.ts"))
  modules["@/lib/desktop/codevalancheNativeCompactionCapability"] = await compile(path.join(ROOT, "lib/desktop/codevalancheNativeCompactionCapability.ts"))
  modules["./useCodevalancheStudioCompaction"] = await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioCompaction.ts"))
  // QSV-03a: the slash catalog's owner and its pure freshness policy run for real (the clock is the page's own Date).
  modules["../../../lib/client-runtime/codevalancheRouteRequest.ts"] = await compile(path.join(ROOT, "lib/client-runtime/codevalancheRouteRequest.ts"))
  modules["./useCodevalancheStudioSlashCatalog"] = await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioSlashCatalog.ts"))
  modules["./codevalancheStudioSlashCatalogFreshness"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioSlashCatalogFreshness.ts"))
  // QSV-04: the decisions for the eleven UI commands and the adapters behind them run for real.
  modules["./codevalancheStudioUiCommandDecisions"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioUiCommandDecisions.ts"))
  modules["./codevalancheStudioUiCommandAdapters"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioUiCommandAdapters.ts"))
  // The panel's UI slash commands live in their own hook since the 800-line cap on the panel (Astra 104).
  modules["./useCodevalancheStudioHarnessUiCommands"] = await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioHarnessUiCommands.ts"))
  // QSV-04 /copy: the transcript rule for the last finished answer runs for real.
  modules["./codevalancheStudioCopyableAnswer"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioCopyableAnswer.ts"))
  modules["./codevalancheStudioPeerMessagePresentation"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioPeerMessagePresentation.ts"))
  modules["./contextWindowUsage"] = await compile(path.join(ROOT, "app/studio/_components/contextWindowUsage.ts"))
  // Steering stage 4: the transcript paints queued and lost follow-ups as the person's own bubbles.
  modules["./CodevalancheStudioMidRunMessage"] = await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioMidRunMessage.tsx"))
  modules["./codevalancheStudioMidRunMessageModel"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioMidRunMessageModel.ts"))
  modules["./codevalancheStudioFloatingMenuGeometry"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioFloatingMenuGeometry.ts"))
  modules["./containers/agentChatLostFollowUps"] ??= await compile(path.join(ROOT, "app/studio/_components/containers/agentChatLostFollowUps.ts"))
  modules["./containers/agentChatWatchedAnswer"] ??= await compile(path.join(ROOT, "app/studio/_components/containers/agentChatWatchedAnswer.ts"))
  // n10-S5 (9c5e45f5): the lost follow-ups keep a refused start's own files through this module.
  modules["./agentChatFollowUpAttachments.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/containers/agentChatFollowUpAttachments.ts"))
  modules["./agentChatAttachmentSnapshot.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/containers/agentChatAttachmentSnapshot.ts"))
  // The held Send reads the person's Stops from the real count.
  modules["./containers/agentChatReturnedFollowUp.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/containers/agentChatReturnedFollowUp.ts"))
  modules["./agentChatLostFollowUps.ts"] ??= "module.exports = require('./containers/agentChatLostFollowUps');"
  // Stop with words in the box (steering stage 4): the submit actions ask the real stop-and-redirect rule;
  // the harness live-input table is taken from the real registry for every harness id.
  modules["./containers/agentChatSteerFiles"] ??= await compile(path.join(ROOT, "app/studio/_components/containers/agentChatSteerFiles.ts"))
  modules["./agentChatFollowUpSubmitPlan.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/containers/agentChatFollowUpSubmitPlan.ts"))
  modules["../../../../lib/ai/codevalancheComposerFollowUpContract.ts"] ??= await compile(path.join(ROOT, "lib/ai/codevalancheComposerFollowUpContract.ts"))
  // Drumul zilei (28 Nov 2026): the running placeholder names the other send key (Ctrl+Enter) from the real contract and registry.
  modules["../../../lib/ai/codevalancheComposerFollowUpContract.ts"] ??= "module.exports = require('../../../../lib/ai/codevalancheComposerFollowUpContract.ts');"
  modules["@/lib/ai/codevalancheComposerFollowUpContract"] ??= "module.exports = require('../../../../lib/ai/codevalancheComposerFollowUpContract.ts');"
  modules["./containers/agentChatFollowUpSubmitPlan.ts"] ??= modules["./agentChatFollowUpSubmitPlan.ts"]
  modules["./codevalancheStudioComposerRunningPlaceholder"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerRunningPlaceholder.ts"))
  if (!modules["../../../../lib/ai/codevalancheHarnessRegistry.ts"]) {
    // As a file URL: on Windows an absolute path ("C:\...") is not a module specifier, and every panel test failed here.
    const registry = await import(pathToFileURL(path.join(ROOT, "lib/ai/codevalancheHarnessRegistry.ts")).href)
    const liveInput = Object.fromEntries(registry.CODEVALANCHE_HARNESS_IDS.map((id: string) => [id, registry.resolveCodevalancheHarnessLiveInputCapability(id)]))
    const none = registry.resolveCodevalancheHarnessLiveInputCapability(null)
    modules["../../../../lib/ai/codevalancheHarnessRegistry.ts"] = `const table = ${JSON.stringify(liveInput)}; const none = ${JSON.stringify(none)};
      exports.resolveCodevalancheHarnessLiveInputCapability = (id) => (id && Object.hasOwn(table, id) ? table[id] : none);`
  }
  if (slashProbe) {
    for (const name of ["@radix-ui/react-slot", "@radix-ui/react-compose-refs", "class-variance-authority", "clsx", "tailwind-merge"]) modules[name] = await fs.readFile(runtimeRequire.resolve(name), "utf8")
    modules["@/components/ui/button"] = await compile(path.join(ROOT, "components/ui/button.tsx"))
    modules["@/components/ui/input"] = await compile(path.join(ROOT, "components/ui/input.tsx"))
    modules["@/components/ui/textarea"] = await compile(path.join(ROOT, "components/ui/textarea.tsx"))
    modules["@/lib/utils"] = await compile(path.join(ROOT, "lib/utils.ts"))
    modules["@/lib/ui/interaction-styles"] = await compile(path.join(ROOT, "lib/ui/interaction-styles.ts"))
    modules["./codevalancheStudioSlashCommands"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioSlashCommands.ts"))
    // Astra 77 gave the menu the shared empty state (real) and the outside-click
    // layer (passed through: no suite here dismisses the menu by an outside click).
    modules["@/components/ui/skeleton"] = await compile(path.join(ROOT, "components/ui/skeleton.tsx"))
    modules["@/components/ui/screen-states"] = await compile(path.join(ROOT, "components/ui/screen-states.tsx"))
    modules["@/components/ui/transient-panel"] = "exports.TransientPanel = props => props.children;"
    modules["@/app/studio/_components/CodevalancheStudioSlashCommandMenu"] = await compile(path.join(ROOT, "app/studio/_components/CodevalancheStudioSlashCommandMenu.tsx"))
    modules["./codevalancheStudioComposerTriggerModel"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerTriggerModel.ts"))
    modules["./CodevalancheStudioChatComposerAttachments"] = `const React=require('react'); const {Button}=require('@/components/ui/button');
      exports.CodevalancheStudioComposerAddMenu=(props)=>React.createElement(Button,{variant:'unstyled',size:'unstyled',type:'button','aria-label':'studio.core.openAddMenu',onClick:props.onOpenSlashCommandMenu},'+');
      for(const name of ['CodevalancheStudioChatPendingAttachments','CodevalancheStudioComposerReferenceChips','CodevalancheStudioComposerReferenceMenu','CodevalancheStudioComposerModelNotice']) exports[name]=()=>null;`
    modules["lucide-react"] = "const React=require('react');module.exports=new Proxy({}, {get:()=>props=>React.createElement('span',props)});"
  }
  modules["@/lib/localization/codevalancheStudioLocalization.ts"] = "module.exports = require('@/lib/localization/codevalancheStudioLocalization');"
  modules["../../../lib/localization/codevalancheStudioLocalization.ts"] = "module.exports = require('@/lib/localization/codevalancheStudioLocalization');";
  modules["./CodevalancheRecipes"] = "exports.CodevalancheRecipePinProvider = props => props.children; exports.CodevalancheUseRecipeDialog = () => null;"
  modules["./useCodevalancheRecipes"] = "exports.useCodevalancheRecipes = () => ({ready:true,recipes:[]});"
  modules["./useGithubTaskComposer"] = "exports.useGithubTaskComposer = () => ({reading:false,task:undefined,notice:undefined,onPaste:()=>undefined,onKeyDown:()=>undefined,importInput:()=>false,submitted:()=>undefined,remove:()=>undefined});"
  modules["./CodevalancheGithubTaskCard"] = "exports.CodevalancheGithubTaskCard = () => null;"
  modules["./CodevalancheStudioContinueAlternateModelOffer"] = "exports.CodevalancheStudioContinueAlternateModelOffer = () => null;"
  // Astra 95: the plan-entry helpers run for real (the long-conversation band was removed 7 Dec 2026).
  modules["./codevalancheConversationAdvisory"] = await compile(path.join(ROOT, "app/studio/_components/codevalancheConversationAdvisory.ts"))
  // Astra 95's quota row only shows once a usage limit is reached; no suite here reaches one.
  modules["./CodevalancheQuotaRecoveryRow"] = "exports.CodevalancheQuotaRecoveryRow = () => null;"
  modules["@/lib/recipes/codevalancheRecipes"] = await compile(path.join(ROOT, "lib/recipes/codevalancheRecipes.ts"))
  modules["../../../lib/recipes/codevalancheRecipes.ts"] = modules["@/lib/recipes/codevalancheRecipes"]
  // Astra 93's next-message suggestion: its context and hook run for real (it
  // stays idle here: no local model is configured in these fixtures).
  modules["./composerPredictionContext"] = await compile(path.join(ROOT, "app/studio/_components/composerPredictionContext.ts"))
  modules["./useComposerPrediction"] = await compile(path.join(ROOT, "app/studio/_components/useComposerPrediction.ts"))
  modules["@/lib/ai/composerPrediction"] = await compile(path.join(ROOT, "lib/ai/composerPrediction.ts"))
  modules["../../../lib/ai/composerPrediction.ts"] = "module.exports = require('@/lib/ai/composerPrediction');"
  modules["../../../lib/agent/codevalancheAgentRunStatusTable.ts"] = await compile(path.join(ROOT, "lib/agent/codevalancheAgentRunStatusTable.ts"))
  modules["@/lib/desktop/settings/codevalancheDesktopSettingsReadOrder"] = await compile(path.join(ROOT, "lib/desktop/settings/codevalancheDesktopSettingsReadOrder.ts"))
  // WHAT THE PANEL GAINED SINCE THIS MAP WAS WRITTEN (1.1.33 to 1.1.45). An unmapped import throws "Unexpected
  // mounted panel dependency" before the composer exists, so every suite built on this harness timed out. The same
  // choices as `tests/codevalanche-composer-fast-request-mounted.test.mts`: pure modules run for real, and a view
  // these fixtures never show renders nothing.
  modules["./CodevalancheStudioVisualPicker"] ??= "exports.ConversationBackdrop = () => null;"
  modules["./codevalancheStudioConversationTouchedFiles.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioConversationTouchedFiles.ts"))
  modules["@/components/ui/test-ids"] ??= await compile(path.join(ROOT, "components/ui/test-ids.ts"))
  modules["@/lib/codevalanche/workspace/codevalancheConversationLink.ts"] ??= await compile(path.join(ROOT, "lib/codevalanche/workspace/codevalancheConversationLink.ts"))
  modules["./useCodevalancheComposerConversationLinks"] ??= await compile(path.join(ROOT, "app/studio/_components/useCodevalancheComposerConversationLinks.ts"))
  modules["./CodevalancheConversationLinkChip"] ??= `const React=require('react');const {splitCodevalancheConversationLinks}=require('@/lib/codevalanche/workspace/codevalancheConversationLink.ts');
    exports.CodevalancheConversationLinkedText=({text})=>React.createElement(React.Fragment,null,splitCodevalancheConversationLinks(text).map((part,index)=>typeof part==='string'?part:React.createElement('a',{key:index},part.title)));
    exports.CodevalancheComposerConversationLinks=()=>null;exports.CodevalancheConversationLinkChip=()=>null;`
  modules["./CodevalancheStudioHandoffDivider"] ??= "exports.CodevalancheStudioHandoffDivider = () => null;"
  modules["./CodevalancheStudioNewTaskPlace"] ??= "exports.CodevalancheStudioNewTaskPlace = () => null;"
  modules["./codevalancheStudioNewTaskFolderActions"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioNewTaskFolderActions.ts"))
  modules["./codevalancheStudioNewTaskPlaceModel"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioNewTaskPlaceModel.ts"))
  modules["./codevalancheStudioNewTaskDraftCarry"] ??= "exports.carryCodevalancheStudioNewTaskDraft = () => { throw new Error('a new task draft carry is not exercised here'); };"
  modules["./CodevalancheStudioProjectsAgentLinks.tsx"] ??= "exports.CodevalancheStudioProjectsAgentLinks = () => null;"
  modules["./codevalancheStudioProjectFolders.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioProjectFolders.ts"))
  modules["../../../lib/ui/codevalancheRendererRowsForWrite.ts"] ??= await compile(path.join(ROOT, "lib/ui/codevalancheRendererRowsForWrite.ts"))
  modules["./codevalancheStudioWorkspaceCreateOnce.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheStudioWorkspaceCreateOnce.ts"))
  modules["../../../lib/agent/codevalanchePeerMessageTurn.ts"] ??= await compile(path.join(ROOT, "lib/agent/codevalanchePeerMessageTurn.ts"))
  modules["../../../lib/projects/codevalancheProjectsContextBlock.ts"] ??= await compile(path.join(ROOT, "lib/projects/codevalancheProjectsContextBlock.ts"))
  modules["./codevalancheDesktopBootRequestsInFlight.ts"] ??= await compile(path.join(ROOT, "lib/desktop/codevalancheDesktopBootRequestsInFlight.ts"))
  modules["@/lib/desktop/codevalancheDesktopBootRequestsInFlight.ts"] ??= "module.exports = require('./codevalancheDesktopBootRequestsInFlight.ts');"
  // Voice mode in the send slot (9 Nov 2026). Its per-window stores and the slot's rule run for real; voice mode
  // itself is stood in for by the suites that use this harness, so the slot is the ordinary Send. The editor row
  // reads only the pure progress classifier of the cue player (which loads every locale's spoken phrases).
  modules["./codevalancheVoiceModeSlot.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheVoiceModeSlot.ts"))
  modules["./codevalancheVoiceModeOneAtATime.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheVoiceModeOneAtATime.ts"))
  modules["./CodevalancheComposerVoiceSendSlot"] ??= await compile(path.join(ROOT, "app/studio/_components/CodevalancheComposerVoiceSendSlot.tsx"))
  modules["@/components/ui/voice-live"] ??= "exports.VoiceLiveControl = () => null; exports.VoiceStartButton = () => null; exports.VoiceGlow = () => null;"
  modules["./codevalancheVoiceModeCues"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheVoiceModeCues.ts"), "classifyCodevalancheVoiceProgress")
  // The reply projection splits an answer into its spoken parts with the real, dependency-free rule.
  modules["../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"] ??= await compile(path.join(ROOT, "lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"))
  // The shared screen states draw the library's banner and spinner (1e74bc0f6); the banner words a failure with
  // the real, dependency-free sentence rule.
  modules["@/components/ui/banner"] ??= await compile(path.join(ROOT, "components/ui/banner.tsx"))
  modules["@/components/ui/spinner"] ??= "exports.Spinner = () => null;"
  // Every composer hover is the library tooltip since 9 Nov 2026 (ebb118ff2); these fixtures never hover, so it draws its trigger only.
  modules["@/components/ui/tooltip"] ??= "exports.SimpleTooltip = (props) => props.children; exports.TooltipProvider = (props) => props.children; exports.TOOLTIP_OFFSET_INSIDE_CARD = 4;"
  modules["@/lib/agent/codevalancheUserFacingFailure"] ??= await compile(path.join(ROOT, "lib/agent/codevalancheUserFacingFailure.ts"))
  Object.assign(modules, await buildCodevalancheSecretShapeBrowserModules())
  modules["./codevalancheSecretLikeRedaction.ts"] ??= await compile(path.join(ROOT, "lib/agent/codevalancheSecretLikeRedaction.ts"))
  modules["../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"] ??= await compile(path.join(ROOT, "lib/ui/codevalancheDurableRendererPreferenceEvents.ts"))
  // f51: /export downloads through the conversation menu's own export; the mounted panel records the call instead.
  modules["./CodevalancheConversationTransfer"] ??= "exports.downloadConversationTransfer = async (workspaceId, conversationId) => { (globalThis.__conversationExports ??= []).push([workspaceId, conversationId]); return null };"
  // UI icons proxy: returns a lightweight span component for any imported icon name.
  modules["@/components/ui/icons"] ??= "const React = require('react'); module.exports = new Proxy({}, { get: (_, name) => name === '__esModule' ? true : (props) => React.createElement('span', props) });"
  // Plan-ready row component compiled from real source (small component using already-mapped UI modules).
  modules["./CodevalanchePlanReadyRow"] ??= await compile(path.join(ROOT, "app/studio/_components/CodevalanchePlanReadyRow.tsx"))
  // Plan implementation rule stand-in: these composer fixtures never finish a plan in plan mode.
  // 28 Nov 2026: the transcript and the composer each sit in a panel boundary; here it only passes its children on.
  modules["./CodevalancheStudioPanelBoundary"] ??= "exports.CodevalancheStudioPanelBoundary = ({ children }) => children;"
  modules["./codevalancheStudioPlanImplementation.ts"] ??= "exports.isCodevalancheStudioPlanPermission = () => false; exports.resolveCodevalancheStudioPlanImplementationPermission = () => null; exports.resolveCodevalancheStudioPlanImplementationOffer = () => null; exports.buildCodevalancheStudioPlanImplementationMessage = (request, draft) => draft.trim() ? request + '\\n\\n' + draft.trim() : request;"
  // Visual dock stand-in: transcript wraps children in the dock provider, while no visual is docked here.
  modules["./CodevalancheStudioVisualDock"] ??= "exports.StudioVisualDockProvider = ({ children }) => children; exports.useStudioVisualDock = () => null; exports.CodevalancheStudioVisualDockPanel = () => null;"
  // Read-aloud stand-in: transcript provides a React context for voice preferences; speech playback is unused here.
  modules["./CodevalancheStudioReadAloud.tsx"] ??= "const React = require('react'); exports.CodevalancheStudioReadAloudPreferences = React.createContext(null); exports.CodevalancheStudioReadAloud = () => null;"
  // Account session hook stand-in: mid-run message checks session status; fixtures stay authenticated without sign-in prompts.
  modules["@/lib/codevalanche/session/useCodevalancheSession.ts"] ??= "const snapshot = { status: 'authenticated', session: null, isLoading: false }; exports.useCodevalancheSession = () => snapshot; exports.useCodevalancheSessionSelector = (selector) => selector(snapshot);"
  // Account entry client stand-in: sign-in entry is never triggered in these composer fixtures.
  modules["@/lib/codevalanche/session/codevalancheAccountEntryClient"] ??= "exports.requestCodevalancheAccountEntry = async () => ({ ok: false });"
  // Coordinator effort lift rule compiled from real source (small pure module with type-only imports).
  modules["./codevalancheCoordinatorEffort.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/codevalancheCoordinatorEffort.ts"))
  modules["./useCodevalancheStudioCoordinatorConversationRole.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioCoordinatorConversationRole.ts"))
  // Bootstrap read-recovery module compiled from real source; aliases its single already-compiled timing dependency.
  modules["../../../../lib/desktop/codevalancheDesktopBootRequestTiming.ts"] ??= "module.exports = require('@/lib/desktop/codevalancheDesktopBootRequestTiming.ts');"
  modules["./boot/codevalancheStudioReadRecovery.ts"] ??= await compile(path.join(ROOT, "app/studio/_components/boot/codevalancheStudioReadRecovery.ts"))
  // Archived projects hook stand-in: no projects are archived in these composer fixtures.
  modules["./project-settings/useCodevalancheStudioArchivedProjects.ts"] ??= "exports.useCodevalancheStudioArchivedProjects = () => ({});"
  // F01 (23 Dec 2026): these conversations belong to no Coordinator's team, so the box keeps its own words and no link asks for old history.
  modules["./useCodevalancheStudioComposerRecipient"] ??= "exports.useCodevalancheStudioComposerRecipient = () => null;"
  // What New task shows (N48, 23 Dec 2026) runs for real.
  modules["./useCodevalancheStudioNewTaskScreen"] ??= await compile(path.join(ROOT, "app/studio/_components/useCodevalancheStudioNewTaskScreen.ts"))
  await addMergedComposerModules(modules, file => compile(path.join(ROOT, file)))
  modules["./codevalancheStudioMessageReach"] ??= "exports.useCodevalancheStudioMessageReader = () => {};"
  await buildCodevalancheChromiumBundle({
    entry: 'require("zod")',
    serverPackageExports: new Set(["zod"]),
  }, modules)
  modules.zod = `module.exports=require(${JSON.stringify(runtimeRequire.resolve("zod"))})`
  Object.assign(modules, extra.modules ?? {})
  await addGeneratedContractModules(modules)
  const factories = Object.entries(modules).map(([id, source]) => (
    `${JSON.stringify(id)}: function(module, exports, require, process) {\n${source}\n}`
  )).join(",\n")
  return `
    (() => {
      const factories = { ${factories} };
      const cache = {};
      const process = { env: { NODE_ENV: "development" } };
      function require(id) {
        if (!Object.hasOwn(factories, id)) throw new Error("Unexpected mounted panel dependency: " + id);
        if (cache[id]) return cache[id].exports;
        const module = { exports: {} };
        cache[id] = module;
        factories[id](module, module.exports, require, process);
        return module.exports;
      }
      require("entry");
    })();
  `
}

async function compile(file: string, pureFunctionName?: string): Promise<string> {
  let source = await fs.readFile(file, "utf8")
  if (pureFunctionName) {
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    const declaration = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === pureFunctionName)
    if (!declaration) throw new Error(`Missing production function: ${pureFunctionName} in ${file}`)
    source = declaration.getText(sourceFile)
  }
  return ts.transpileModule(source, {
    compilerOptions: { esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: file,
  }).outputText
}
