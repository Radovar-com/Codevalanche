import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { createBrowserRemoteFetch } from "../../lib/browser-remote/browserRemoteFetch.ts"
import { resolveBrowserRemoteOperation } from "../../lib/browser-remote/browserRemoteOperations.ts"
import { createStudioChatModelDiscovery } from "../../app/studio/_components/containers/studioChatModelDiscovery.ts"

const pcModel = {
  id: "openai-compatible-local:probe-harness-model", label: "probe-harness-model", provider: "openai-compatible-local",
  providerStatus: "ready", modelChoice: { connectionId: "pc-account", driverId: "openai-compatible-local", modelId: "probe-harness-model", harnessId: "claude-code" },
  harnessAvailability: [{ harnessId: "claude-code", executable: true, reason: null }],
}
const catalog = { ok: true, harnessId: "claude-code", providerSupported: true, profiles: [{ id: "manual", allowed: true, description: null }, { id: "acceptEdits", allowed: true, description: null }] }

async function mount(t: TestContext, seed = false, browser = false) {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=> 'ltr';exports.readCodevalancheTextDirection=()=> 'ltr';",
    },
    entry: `import React from 'react';import {createRoot} from 'react-dom/client';
      import {BrowserRemoteSurfaceProvider} from '@/lib/browser-remote/BrowserRemoteSurfaceContext';
      import {useAgentChatNativePermissionCatalog} from '@/app/studio/_components/containers/useAgentChatNativePermissionCatalog';
      import {useCodevalancheStudioHarnessPermissionMode} from '@/app/studio/_components/useCodevalancheStudioHarnessPermissionMode';
      import {CodevalancheStudioNativePermissionPicker as Picker} from '@/app/studio/_components/CodevalancheStudioNativePermissionPicker';
      import {writeCodevalancheStudioNativePermissionCatalogCache} from '@/app/studio/_components/codevalancheStudioNativePermissionModel';
      import {createCodevalancheNativePermissionFromCatalog,CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID as DEFAULT} from '@/lib/ai/codevalancheNativePermission';
      import {hasCurrentCodevalancheStudioNativePermission,canSubmitCodevalancheStudioComposerPrompt} from '@/app/studio/_components/codevalancheStudioComposerSubmitGate';
      import {resolveWorkspaceNativePermissionPreference} from '@/app/studio/_components/containers/studioComposerDraftStorage';
      const requests=[],saved=[];let change,read,last,retry,changes=0;
      const catalog=${JSON.stringify(catalog)};
      const initial={tenantId:'pc-tenant',userId:'pc-user',workspaceId:'pc-project',workspaceRoot:'D:/controlled-project',modelId:${JSON.stringify(pcModel.id)},harnessId:'claude-code',connectionId:'pc-account',authorityEpoch:'epoch-a'};
      if(${seed})writeCodevalancheStudioNativePermissionCatalogCache(initial,catalog);
      window.fetch=(url,init)=>new Promise(resolve=>requests.push({url:String(url),init,resolve}));
      function Probe(){const[scope,setScope]=React.useState(initial),[picked,setPicked]=React.useState(null),[observed,setObserved]=React.useState(null);
        change=patch=>setScope(s=>({...s,...patch}));
        const discovery=useAgentChatNativePermissionCatalog({scope,identityAdmitted:true});
        const permission=resolveWorkspaceNativePermissionPreference({harnessId:scope.harnessId,explicitlySelected:picked===null?null:createCodevalancheNativePermissionFromCatalog({catalog:discovery.catalog,harnessId:scope.harnessId,profileId:picked}),stored:null,catalog:discovery.catalog});
        const mode=useCodevalancheStudioHarnessPermissionMode({harnessId:scope.harnessId,scope,reportedMode:observed,enabled:picked===null});
        const nativeReady=hasCurrentCodevalancheStudioNativePermission({harnessId:scope.harnessId,permission,policyReady:discovery.policyReady});
        const sendReady=canSubmitCodevalancheStudioComposerPrompt({promptText:'controlled prompt',readOnlyReason:null,hasWorkspace:true,hasRunnableModel:true,nativePermissionReady:nativeReady,isSubmittingPrompt:false,isRunningAgent:false,hasUploadingAttachments:false,hasReadyAttachment:false,blockingNotice:null});
        last=discovery;retry=discovery.retry;read=()=>({status:discovery.status,policyReady:discovery.policyReady,sendReady,permission,modeStatus:mode.status,vocabulary:discovery.vocabulary,changes,requests:requests.map(r=>({url:r.url,aborted:r.init.signal?.aborted===true}))});
        window.probe.setObserved=setObserved;
        return <><button data-testid="send" disabled={!sendReady}>Send</button><Picker harnessId={scope.harnessId} catalog={discovery.catalog} value={permission} policyReady={discovery.policyReady} preferredProfileId={null} vocabulary={discovery.vocabulary} discoveryStatus={discovery.status} harnessModeState={mode} onRetry={()=>retry()} onChange={p=>{changes++;setPicked(p.value)}}/><output>{JSON.stringify(read())}</output></>;
      }
      window.probe={read:()=>read(),change:patch=>change(patch),retry:()=>retry(),save:()=>saved.push(last.isPolicyCurrent),savedCurrent:i=>saved[i](),setObserved:null,
        settle:(i,body,status=200)=>requests[i].resolve(new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}}))};
      createRoot(document.getElementById('root')).render(${browser ? "<BrowserRemoteSurfaceProvider><Probe/></BrowserRemoteSurfaceProvider>" : "<Probe/>"});window.__ready=true;`,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { fakeClock: true })
  t.after(() => assert.deepEqual(errors, []))
  await page.waitForFunction(() => probe.read().requests.length === 2)
  return page
}

async function assertUnavailableIsAMenu(page: Awaited<ReturnType<typeof mount>>) {
  // ui-1141 (9 Nov 2026): a failed read is the same menu, never a dead red button.
  const picker = page.getByTestId("codevalanche-native-permission-picker")
  assert.equal(await picker.count(), 1)
  assert.equal(await picker.isDisabled(), false)
  assert.equal(await picker.getAttribute("data-permission-tone"), "warning")
  assert.equal(await picker.locator(".cv-chevron").count(), 1, "the chevron says it opens")
  await picker.click()
  await page.getByTestId("codevalanche-native-permission-unavailable").waitFor()
  assert.equal(await page.getByTestId("codevalanche-native-permission-retry").count(), 1)
  assert.equal(await page.locator("[role=menu] [disabled], [role=menu] [aria-disabled=true]").count(), 0, "no disabled control")
  await page.keyboard.press("Escape")
}

declare global {
  var probe: {
    read(): { status: string; policyReady: boolean; sendReady: boolean; permission: { value: string } | null; modeStatus: string; changes: number; vocabulary: { profiles: { id: string }[] } | null; requests: { url: string; aborted: boolean }[] }
    change(patch: Record<string, string>): void
    retry(): void
    save(): void
    savedCurrent(index: number): boolean
    setObserved(mode: unknown): void
    settle(index: number, body: unknown, status?: number): void
  }
}

test("canonical desktop permission presentation stays unchanged while a qualified harness default may Send and its display read is pending", async t => {
  const page = await mount(t)
  assert.equal(await page.getByTestId("send").isDisabled(), false, "Send is never held back by the permission read")
  assert.equal(await page.evaluate(() => probe.read().policyReady), false)
  await page.evaluate(body => probe.settle(0, body), catalog)
  await page.waitForFunction(() => probe.read().policyReady)
  assert.equal(await page.getByTestId("send").isDisabled(), false)
  assert.equal(await page.evaluate(() => probe.read().modeStatus), "loading")
  assert.match(await page.getByTestId("codevalanche-native-permission-picker").innerText(), /Checking permissions/)
  assert.equal(await page.evaluate(() => probe.read().permission?.value), "codevalanche:harness-default", "leaves native mode to the actual harness, without guessed mode/grants")
  await page.evaluate(() => probe.settle(1, { ok: true, harnessId: "claude-code", mode: null }))
  await page.waitForFunction(() => probe.read().modeStatus === "ready")
  assert.doesNotMatch(await page.getByTestId("codevalanche-native-permission-picker").innerText(), /Checking permissions/)
  assert.equal(await page.getByTestId("send").isDisabled(), false)
})

test("persisted vocabulary remains display only and a PC refusal never becomes composer READY", async t => {
  const page = await mount(t, true, true)
  assert.deepEqual(await page.evaluate(() => probe.read().vocabulary?.profiles.map(p => p.id)), ["manual", "acceptEdits"])
  assert.equal(await page.getByTestId("send").isDisabled(), false, "Send is never held back by the permission read")
  await page.evaluate(() => probe.settle(0, { ok: false, error: "permission_read_refused" }, 403))
  await page.waitForFunction(() => probe.read().status === "error")
  assert.equal(await page.evaluate(() => probe.read().permission?.value), "codevalanche:harness-default", "no profile is guessed: the harness decides, as its CLI does")
  assert.equal(await page.getByTestId("send").isDisabled(), false, "Send is never held back by the permission read")
  await assertUnavailableIsAMenu(page)
})

test("a qualified current-scope PC snapshot stays READY during a follow-up and preserves its exact explicit native mode", async t => {
  const page = await mount(t, false, true)
  await page.evaluate(body => probe.settle(0, { ...body, revalidating: true }), catalog)
  await page.waitForFunction(() => probe.read().policyReady)
  await page.getByTestId("codevalanche-native-permission-picker").press("Enter")
  await page.locator('[role="menuitemradio"][data-permission-mode="manual"]').click()
  assert.equal(await page.evaluate(() => probe.read().permission?.value), "manual")
  assert.doesNotMatch(await page.getByTestId("codevalanche-native-permission-picker").innerText(), /Checking permissions/)
  await page.clock.runFor(3000)
  await page.waitForFunction(() => probe.read().requests.length === 3)
  assert.equal(await page.getByTestId("send").isDisabled(), false)
  await page.evaluate(() => probe.settle(2, { ok: false, error: "follow_up_unavailable" }, 503))
  await page.clock.runFor(1)
  assert.equal(await page.evaluate(() => probe.read().policyReady), true)
  assert.equal(await page.evaluate(() => probe.read().permission?.value), "manual")
})

test("current-vs-stale permission tickets fence same-key retries and old responses cannot authorize a changed account/epoch", async t => {
  const page = await mount(t, false, true)
  await page.evaluate(body => probe.settle(0, body), catalog)
  await page.waitForFunction(() => probe.read().policyReady)
  await page.evaluate(() => { probe.save(); probe.retry() })
  assert.equal(await page.evaluate(() => probe.savedCurrent(0)), false, "retry withdraws authority before its render commits")
  await page.waitForFunction(() => probe.read().requests.length === 3)
  assert.equal(await page.getByTestId("send").isDisabled(), false, "Send is never held back by the permission read")
  await page.evaluate(() => probe.change({ connectionId: "pc-account-new", authorityEpoch: "epoch-b" }))
  await page.waitForFunction(() => probe.read().requests.length === 5)
  await page.evaluate(body => probe.settle(2, body), catalog)
  await page.clock.runFor(1)
  assert.equal(await page.getByTestId("send").isDisabled(), false, "Send is never held back by the permission read")
  await page.evaluate(body => probe.settle(3, body), catalog)
  await page.waitForFunction(() => probe.read().policyReady)
  assert.equal(await page.evaluate(() => probe.savedCurrent(0)), false)
  assert.equal(await page.getByTestId("send").isDisabled(), false)
})

test("observed harness mode changes presentation only and does not select a profile or send any outbound turn", async t => {
  const page = await mount(t, false, true)
  await page.evaluate(body => probe.settle(0, body), catalog)
  await page.waitForFunction(() => probe.read().policyReady)
  await page.evaluate(() => probe.setObserved({ harnessId: "claude-code", modeId: "acceptEdits", source: "runtime" }))
  await page.clock.runFor(1)
  assert.equal(await page.getByTestId("codevalanche-native-permission-picker").getAttribute("data-permission-mode"), "acceptEdits")
  assert.equal(await page.getByTestId("codevalanche-native-permission-picker").getAttribute("data-permission-source"), "harness")
  assert.equal(await page.evaluate(() => probe.read().changes), 0)
  assert.equal(await page.evaluate(() => probe.read().permission?.value), "codevalanche:harness-default")
  assert.equal(await page.evaluate(() => probe.read().requests.every(r => r.url.includes("/permissions?"))), true)
  assert.equal(await page.evaluate(() => probe.read().requests.length), 2)
})

test("real browser model discovery has no invented pending model/default and rejects a stale response before publishing exact PC identity", async () => {
  const pending: { resolve: (value: { status: number; headers: Record<string, string>; body: unknown }) => void }[] = []
  const operations: unknown[] = [], actions: unknown[] = []
  const remote = createBrowserRemoteFetch({ origin: "https://viewer.example", resolveOperation: resolveBrowserRemoteOperation,
    localFetch: async () => { throw Error("viewer service must not supply models") }, transport: { request: request => {
      operations.push(request.body)
      return new Promise(resolve => pending.push({ resolve }))
    } } })
  const discovery = createStudioChatModelDiscovery({ dispatch: action => actions.push(action), readDesktopMode: () => ({ enabled: false }),
    fetchDesktopModels: async () => { throw Error("browser is not native") },
    fetchCodevalancheModels: async () => (await remote("/api/codevalanche/models")).json(), fetchDesktopRuntimeModels: async () => [], mergeModelsWithDesktopRuntimeModels: models => models })
  const old = discovery.loadCodevalancheChatModels()
  discovery.invalidateModelAuthority()
  const current = discovery.loadCodevalancheChatModels()
  // The files adapter answers first, so each read reaches the PC a few ticks
  // later; the stale check rests on the sequence the load took synchronously.
  for (let tick = 0; tick < 50 && pending.length < 2; tick++) await Promise.resolve()
  assert.equal(pending.length, 2, "both reads reached the PC")
  assert.deepEqual(actions, [{ type: "chat/setModelDiscovery", models: [], status: "loading", fallbackReason: null, defaultModelId: "" }], "authority invalidation clears the old list; no pending model is guessed")
  pending[0]!.resolve({ status: 200, headers: { "content-type": "application/json" }, body: { source: "live", models: [{ ...pcModel, id: "stale-model" }], defaultModelId: "stale-model" } })
  await old
  assert.equal(actions.length, 1, "the old PC answer cannot republish its catalog after authority invalidation")
  pending[1]!.resolve({ status: 200, headers: { "content-type": "application/json" }, body: { source: "live", models: [pcModel], defaultModelId: pcModel.id } })
  await current
  assert.deepEqual(actions.at(-1), { type: "chat/setModelDiscovery", status: "live", models: [pcModel], defaultModelId: pcModel.id, fallbackReason: null, connections: null })
  assert.deepEqual(operations, [{ operationId: "models.read", params: {} }, { operationId: "models.read", params: {} }])
})

test("real selected browser model chip contains the PC model name without tier, provider, harness or effort suffixes", async t => {
  const script = await buildCodevalancheChromiumBundle({ stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=> 'ltr';exports.readCodevalancheTextDirection=()=> 'ltr';",
  }, entry: `import React from 'react';import {createRoot} from 'react-dom/client';import {CodevalancheStudioModelPicker as Picker,getChatModelShortLabel,getChatModelTriggerShortLabel} from '@/app/studio/_components/CodevalancheStudioModelPicker';
    const model=${JSON.stringify({ ...pcModel, tier: "local", modelSource: { kind: "local", name: "OpenAI-compatible" } })};
    function Probe(){const ref=React.useRef(null);return <Picker containerRef={ref} disabled={false} fallbackNote="" onOpenChange={()=>{}} onSelectIntelligence={()=>{}} onSelectModelIntelligence={()=>{}} onSelectModelId={()=>{}} onViewChange={()=>{}} open={false} orderedModelOptions={[model]} selectedIntelligence="high" selectedIntelligenceLabel="High" selectedModel={model} selectedModelId={model.id} selectedModelShortLabel={getChatModelShortLabel(model.label)} selectedModelTriggerShortLabel={getChatModelTriggerShortLabel(model.label)} status="live" triggerLabel={model.label} triggerTitle={model.label} view="root"/>};createRoot(document.getElementById('root')).render(<Probe/>);window.__ready=true;` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  t.after(() => assert.deepEqual(errors, []))
  assert.equal(await page.getByRole("button").innerText(), pcModel.label)
})

test("unknown harness response and PC catalogs with no allowed profiles never supply executable browser permission", async t => {
  const page = await mount(t, false, true)
  await page.evaluate(body => probe.settle(0, { ...body, harnessId: "codex" }), catalog)
  await page.waitForFunction(() => probe.read().status === "error")
  assert.equal(await page.getByTestId("send").isDisabled(), false, "Send is never held back by the permission read")
  assert.equal(await page.evaluate(() => probe.read().permission?.value), "codevalanche:harness-default", "no profile is guessed: the harness decides, as its CLI does")
  for (const supported of [false, true]) {
    await page.evaluate(() => probe.retry())
    const count = supported ? 4 : 3
    await page.waitForFunction(n => probe.read().requests.length === n, count)
    await page.evaluate(({ index, supported }) => probe.settle(index, { ok: true, harnessId: "claude-code", providerSupported: supported, profiles: [{ id: "manual", allowed: false, description: null }] }), { index: count - 1, supported })
    await page.waitForFunction(() => probe.read().status === "ready")
    assert.equal(await page.getByTestId("send").isDisabled(), false, "Send is never held back by the permission read")
    assert.equal(await page.evaluate(() => probe.read().permission?.value), "codevalanche:harness-default", "no profile is guessed: the harness decides, as its CLI does")
  }
})

test("browser qualified policy separates mode-name loading from Checking permissions without guessing a mode or delaying Send", async t => {
  const page = await mount(t, false, true)
  const picker = page.getByTestId("codevalanche-native-permission-picker")
  assert.match(await picker.innerText(), /Checking permissions/)
  assert.equal(await picker.getAttribute("data-browser-permission-read"), "policy")
  assert.equal(await page.getByTestId("send").isDisabled(), false, "Send is never held back by the permission read")
  await page.evaluate(body => probe.settle(0, body), catalog)
  await page.waitForFunction(() => probe.read().policyReady)
  assert.equal(await picker.innerText(), "")
  assert.equal(await picker.getAttribute("aria-label"), "AI app permissions")
  assert.equal(await picker.getAttribute("aria-busy"), "true")
  assert.equal(await picker.getAttribute("data-browser-permission-read"), "mode")
  assert.equal(await picker.getAttribute("data-permission-mode"), "")
  assert.equal(await page.getByTestId("send").isDisabled(), false)
  assert.equal(await page.evaluate(() => probe.read().permission?.value), "codevalanche:harness-default")
  await page.evaluate(() => probe.settle(1, { ok: true, harnessId: "claude-code", mode: null }))
  await page.waitForFunction(() => probe.read().modeStatus === "ready")
  assert.equal(await picker.getAttribute("aria-busy"), null)
  assert.equal(await picker.getAttribute("data-browser-permission-read"), "settled")
  assert.equal(await picker.getAttribute("data-permission-mode"), "")
  assert.equal(await page.evaluate(() => probe.read().changes), 0)
})

test("browser refused current policy never becomes READY through its display adapter", async t => {
  const page = await mount(t, true, true)
  await page.evaluate(() => probe.settle(0, { ok: false, error: "permission_read_refused" }, 403))
  await page.waitForFunction(() => probe.read().status === "error")
  assert.equal(await page.getByTestId("send").isDisabled(), false, "Send is never held back by the permission read")
  assert.equal(await page.evaluate(() => probe.read().permission?.value), "codevalanche:harness-default", "no profile is guessed: the harness decides, as its CLI does")
  await assertUnavailableIsAMenu(page)
})

declare global {
  var modelProbe: { set(status: "loading" | "live", selected: boolean): void }
}

test("browser model read keeps the exact PC name while busy and withdraws it when selection is absent", async t => {
  const script = await buildCodevalancheChromiumBundle({ stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=> 'ltr';exports.readCodevalancheTextDirection=()=> 'ltr';",
  }, entry: `import React from 'react';import {createRoot} from 'react-dom/client';import {BrowserRemoteSurfaceProvider} from '@/lib/browser-remote/BrowserRemoteSurfaceContext';import {CodevalancheStudioModelPicker as Picker} from '@/app/studio/_components/CodevalancheStudioModelPicker';
    const model=${JSON.stringify(pcModel)};
    function Probe(){const ref=React.useRef(null),[state,setState]=React.useState({status:'loading',selected:false});window.modelProbe={set:(status,selected)=>setState({status,selected})};
      return <Picker containerRef={ref} disabled={state.status==='loading'} fallbackNote="" onOpenChange={()=>{}} onSelectIntelligence={()=>{}} onSelectModelIntelligence={()=>{}} onSelectModelId={()=>{}} onViewChange={()=>{}} open={false} orderedModelOptions={state.selected?[model]:[]} selectedIntelligence="high" selectedIntelligenceLabel="High" selectedModel={state.selected?model:null} selectedModelId={state.selected?model.id:''} selectedModelShortLabel={model.label} selectedModelTriggerShortLabel={model.label+' (local) · High'} status={state.status} triggerLabel={state.status==='loading'?'Loading…':'Select model'} triggerTitle={state.status==='loading'?'Reading PC models':'PC models'} view="root"/>};createRoot(document.getElementById('root')).render(<BrowserRemoteSurfaceProvider><Probe/></BrowserRemoteSurfaceProvider>);window.__ready=true;` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  t.after(() => assert.deepEqual(errors, []))
  const picker = page.getByRole("button")
  assert.equal(await picker.innerText(), "Loading…")
  assert.equal(await picker.isDisabled(), true)
  assert.equal(await picker.getAttribute("aria-busy"), "true")
  await page.evaluate(() => modelProbe.set("loading", true))
  await page.waitForFunction(() => document.querySelector("button")?.textContent?.trim() === "probe-harness-model")
  assert.equal(await picker.innerText(), pcModel.label)
  assert.equal(await picker.isDisabled(), true, "displaying the retained PC name does not grant readiness")
  assert.equal(await picker.getAttribute("data-browser-model-read"), "pending")
  await page.evaluate(() => modelProbe.set("live", true))
  await page.waitForFunction(() => !document.querySelector("button")?.disabled)
  assert.equal(await picker.innerText(), pcModel.label)
  assert.equal(await picker.getAttribute("aria-busy"), null)
  await page.evaluate(() => modelProbe.set("loading", false))
  await page.waitForFunction(() => document.querySelector("button")?.textContent?.trim() === "Loading…")
  assert.equal(await picker.innerText(), "Loading…", "an absent or withdrawn selection never borrows the prior name")
  assert.equal(await picker.isDisabled(), true)
})

test("a failed permission read opens a menu whose Try again reads the modes again, then every mode can be picked", async t => {
  const page = await mount(t, true, true)
  await page.evaluate(() => probe.settle(0, { ok: false, error: "workspace_root_not_authorized" }, 400))
  await page.waitForFunction(() => probe.read().status === "error")
  await assertUnavailableIsAMenu(page)
  const before = await page.evaluate(() => probe.read().requests.length)
  await page.getByTestId("codevalanche-native-permission-picker").click()
  await page.getByTestId("codevalanche-native-permission-retry").click()
  await page.waitForFunction(count => probe.read().requests.slice(count).some(r => !r.url.includes("part=harness-mode")), before)
  const index = await page.evaluate(count => probe.read().requests.findIndex((r, i) => i >= count && !r.url.includes("part=harness-mode")), before)
  await page.evaluate(([i, body]) => probe.settle(i as number, body), [index, {"ok":true,"harnessId":"claude-code","providerSupported":true,"profiles":[{"id":"manual","allowed":true,"description":null},{"id":"acceptEdits","allowed":true,"description":null}]}] as const)
  await page.waitForFunction(() => probe.read().policyReady)
  for (const [n, mode] of [[1, "acceptEdits"], [2, "manual"]] as const) {
    await page.getByTestId("codevalanche-native-permission-picker").click()
    await page.locator(`[role=menuitemradio][data-permission-mode=${mode}]`).click()
    await page.waitForFunction(count => probe.read().changes === count, n)
    assert.equal(await page.evaluate(() => probe.read().permission?.value), mode, "the pick is what the run receives")
  }
})
