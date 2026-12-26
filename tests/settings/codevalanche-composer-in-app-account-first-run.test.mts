import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { settled } from "../_helpers/codevalancheSettledPage.mts"
registerRepositoryImportResolution()
const { resolveCodevalancheStudioPanelNoModelNotice } = await import("../../app/studio/_components/codevalancheStudioComposerNoModelNotice.ts")
const selection: any = await import("../../app/studio/_components/containers/agentChatNativeDefaultSelection.ts")

/**
 * A new computer: the CLI has no login of its own, so the model list is empty,
 * and Claude was connected in Settings > Your AIs, in the app's own account.
 */
const id = "cvconn_65487525-1420-43ac-8bc3-909a53dad001"
const automatic = { kind: "agent_default", connectionId: id, driverId: "anthropic-cli", harnessId: "claude-code" }
const axis = (state: string) => ({ state, freshness: "unknown", reason: "owner_observation" })
const account = (patch: Record<string, unknown> = {}, vector: Record<string, unknown> = {}) => ({
  kind: "managed_account", connectionId: id, driverId: "anthropic-cli", harnessId: "claude-code", label: "Account",
  legacyConnectionId: "a".repeat(32), managedConfiguration: { revision: 0, enabledForNewRuns: true },
  modelSelection: { kind: "agent_default", availability: "available", choice: automatic, effectiveModelId: null }, modelReferences: [],
  stateVector: { auth: axis("unknown"), policy: axis("unknown"), credential: { saved: axis("saved"), loaded: axis("unknown") }, ...vector }, ...patch,
})
const inventory = (entry: unknown) => ({ observedAt: "2026-12-23T00:00:00.000Z", entries: [entry] })

function openingEffect() {
  const file = "app/studio/_components/containers/useAgentChatDraftContinuity.ts"
  const tree = ts.createSourceFile(file, readFileSync(new URL("../../" + file, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true)
  let found = ""
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === "useEffect" && node.getText(tree).includes("modelId: terminalDefaultChatModelId")) found = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(found)
  return ts.transpileModule(found, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
}
function open(chat: Record<string, unknown>, modelId: string | null = null) {
  const chosen: unknown[] = []
  new Function("useEffect", "isActiveConversationChatStateCurrent", "chat", "composerDraftRef", "locallyRestoredComposerModelRef",
    "terminalDefaultChatModelId", "dispatch", "unresolvedAutomaticScope", "activeConversationKey", "selectCapturedChoice",
    "resolveAgentChatConfiguredFallbackSelection", "resolveAgentChatConfiguredInitialSelection", `const mayOpenOnDefaultModel = true;${openingEffect()}`)(
    (run: () => void) => run(), true, { chatModelsStatus: "fallback", chatModelOptions: [], selectedChatModelId: "", ...chat },
    { current: null }, { current: false }, modelId, (action: any) => chosen.push(action.modelId), { current: null }, "conversation",
    (choice: unknown) => chosen.push(choice), selection.resolveAgentChatConfiguredFallbackSelection, () => null)
  return chosen
}

test("the composer opens on the account connected in the app when the model list has nothing that can run", () => {
  assert.deepEqual(open({ chatConfiguredConnectionInventory: inventory(account()) }), [automatic])
  assert.deepEqual(open({ chatConfiguredConnectionInventory: inventory(account()) }, "codex:gpt-6"), ["codex:gpt-6"], "a model that can run still comes first")
  assert.deepEqual(open({ chatConfiguredConnectionInventory: inventory(account()), chatModelsStatus: "loading" }), [])
  assert.deepEqual(open({ chatConfiguredConnectionInventory: null }), [])
})

test("an account that is signed out or switched off is never chosen for the person", () => {
  for (const entry of [
    account({}, { credential: { saved: axis("unknown"), loaded: axis("unknown") } }),
    account({}, { auth: axis("missing") }),
    account({}, { policy: axis("disabled") }),
    account({ managedConfiguration: { revision: 1, enabledForNewRuns: false } }),
  ]) assert.deepEqual(open({ chatConfiguredConnectionInventory: inventory(entry) }), [])
})

test("the composer does not say that no AI is connected beside a connected account", () => {
  const notice = (patch: Record<string, unknown>) => resolveCodevalancheStudioPanelNoModelNotice({
    chatModelsStatus: "fallback", chatModelsLoadFailed: false, orderedChatModelOptions: [], providerConnections: [], selectedChatModel: null, ...patch } as never)
  assert.equal(notice({}), "connect")
  assert.equal(notice({ configuredConnectionInventory: inventory(account()) }), null)
  assert.equal(notice({ selectedChatRunModelChoice: automatic }), null, "Automatic is a selected model")
})

test("an account connected in Settings gives the composer with no model its own read, and only that composer", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {createStudioChatModelDiscovery} from '@/app/studio/_components/containers/studioChatModelDiscovery';
    import * as published from '@/app/studio/_components/containers/useStudioChatPublishedModels';
    import {createInitialStudioChatState,reduceStudioChat} from '@/app/studio/_state/studioChatSlice';
    import {fetchCodevalancheDesktopModels} from '@/lib/desktop/codevalancheDesktopModelPickerClient';
    import {bindCodevalancheDesktopModelsAuthorityProfileScope} from '@/lib/desktop/codevalancheDesktopModelsAuthoritySnapshot';
    const profile='tenant'+String.fromCharCode(0)+'A';bindCodevalancheDesktopModelsAuthorityProfileScope(profile);
    window.__requests=0;let world='first';window.fetch=async()=>{window.__requests++;return Response.json({source:'live',degraded:false,revalidating:false,fallbackReason:null,catalogGeneration:world,
      defaultModelId:'',models:[{id:'codex:'+world,label:world,provider:'codex'}],connections:[]});};
    window.__publish=async name=>{world=name;await fetchCodevalancheDesktopModels(fetch);};
    function App({modelId}){const[state,dispatch]=React.useReducer(reduceStudioChat,{chat:createInitialStudioChatState({selectedChatModelId:modelId})});
      const discovery=React.useRef(null);if(!discovery.current)discovery.current=createStudioChatModelDiscovery({dispatch,readDesktopMode:()=>({enabled:true}),
        fetchDesktopModels:options=>fetchCodevalancheDesktopModels(fetch,options),fetchCodevalancheModels:async()=>{throw Error('no web')},fetchDesktopRuntimeModels:async()=>[],mergeModelsWithDesktopRuntimeModels:base=>base});
      published.useStudioChatPublishedModels({enabled:true,profileKey:profile,authorityKey:'epoch-A',isCurrent:()=>true,adopt:discovery.current.adoptPublishedDesktopModels});
      published.useStudioChatOpeningModelsRead?.({enabled:true,chat:state.chat,load:discovery.current.loadCodevalancheChatModels});
      return <output data-testid='catalog'>{state.chat.chatModelOptions.map(model=>model.id).join(',')+' '+(state.chat.chatModelsReadOnlyPresentation?'shown only':'can choose')}</output>;
    }
    window.__mount=modelId=>{const host=document.createElement('div');document.getElementById('root').replaceChildren(host);createRoot(host).render(<App modelId={modelId}/>);};window.__ready=true;
  ` })
  t.after(() => assert.deepEqual(errors, []))
  const catalog = page.getByTestId("catalog")
  await page.evaluate(() => (window as any).__mount(""))
  await catalog.waitFor()
  await page.evaluate(() => (window as any).__publish("first"))
  await catalog.filter({ hasText: "codex:first can choose" }).waitFor({ timeout: 5_000 })
  await page.evaluate(() => (window as any).__publish("second"))
  await catalog.filter({ hasText: "codex:second can choose" }).waitFor({ timeout: 5_000 })
  await settled(page)
  assert.equal(await page.evaluate(() => (window as any).__requests), 4, "one read of its own for each published answer")
})

test("two composers with nothing to choose do not answer each other's reads forever", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {createStudioChatModelDiscovery} from '@/app/studio/_components/containers/studioChatModelDiscovery';
    import * as published from '@/app/studio/_components/containers/useStudioChatPublishedModels';
    import {createInitialStudioChatState,reduceStudioChat} from '@/app/studio/_state/studioChatSlice';
    import {fetchCodevalancheDesktopModels} from '@/lib/desktop/codevalancheDesktopModelPickerClient';
    import {bindCodevalancheDesktopModelsAuthorityProfileScope} from '@/lib/desktop/codevalancheDesktopModelsAuthoritySnapshot';
    const profile='tenant'+String.fromCharCode(0)+'A';bindCodevalancheDesktopModelsAuthorityProfileScope(profile);
    window.__requests=0;window.fetch=async()=>{window.__requests++;await new Promise(done=>setTimeout(done,20));return Response.json({source:'live',degraded:false,revalidating:false,fallbackReason:null,catalogGeneration:'one',
      defaultModelId:'',models:[],connections:[]});};
    function Composer(){const[state,dispatch]=React.useReducer(reduceStudioChat,{chat:createInitialStudioChatState({selectedChatModelId:''})});
      const discovery=React.useRef(null);if(!discovery.current)discovery.current=createStudioChatModelDiscovery({dispatch,readDesktopMode:()=>({enabled:true}),
        fetchDesktopModels:options=>fetchCodevalancheDesktopModels(fetch,options),fetchCodevalancheModels:async()=>{throw Error('no web')},fetchDesktopRuntimeModels:async()=>[],mergeModelsWithDesktopRuntimeModels:base=>base});
      published.useStudioChatPublishedModels({enabled:true,profileKey:profile,authorityKey:'epoch-A',isCurrent:()=>true,adopt:discovery.current.adoptPublishedDesktopModels});
      const load=discovery.current.loadCodevalancheChatModels;
      published.useStudioChatOpeningModelsRead({enabled:true,chat:state.chat,load});
      React.useEffect(()=>{void load()},[load]);
      return null;
    }
    createRoot(document.getElementById('root')).render(<><Composer/><Composer/></>);window.__ready=true;
  ` })
  t.after(() => assert.deepEqual(errors, []))
  await page.clock.install()
  // In small steps: each answer is adopted and drawn before the clock goes on, so a read it asks for is made.
  const pass = async () => { for (let step = 0; step < 30; step++) { await page.clock.runFor(50); await settled(page) } }
  await pass()
  const before = await page.evaluate(() => (window as any).__requests)
  await pass()
  const after = await page.evaluate(() => (window as any).__requests)
  assert.equal(after, before, `the main chat and the side chat kept asking: ${before}, then ${after}`)
})
