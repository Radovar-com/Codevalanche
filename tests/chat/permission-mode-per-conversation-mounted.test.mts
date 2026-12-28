import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * The composer's real permission hooks, catalog read and button, as one project's container mounts
 * them, moved between conversations. Send reads the mode at the click, finalizes it, and starts the
 * run through the Studio client; what is asserted is the button and the body of that request.
 */
const HARNESSES = {
  "claude-code": {
    model: "anthropic-cli:fixture", driver: "anthropic-cli", field: "permissionMode",
    profiles: ["auto", "manual", "acceptEdits", "plan", "bypassPermissions"],
    strict: "plan", wide: "acceptEdits", full: "bypassPermissions", ask: "default",
    labels: { plan: "Plan", acceptEdits: "Accept edits", bypassPermissions: "Bypass permissions", default: "Manual" } as Record<string, string>,
  },
  codex: {
    model: "codex:fixture", driver: "codex", field: "permissions",
    profiles: [":read-only", ":workspace", ":danger-full-access"],
    strict: ":read-only", wide: ":workspace", full: ":danger-full-access", ask: ":read-only",
    labels: { ":read-only": "Ask for approval", ":workspace": "Approve for me", ":danger-full-access": "Full access" } as Record<string, string>,
  },
} as const
type HarnessId = keyof typeof HARNESSES
type Read = "loading" | "failed" | "read"
const DEFAULT = "codevalanche:harness-default"

let compiled: Promise<string> | null = null
const bundle = () => compiled ??= buildCodevalancheChromiumBundle({
  entry: `
    import React from 'react'; import {createRoot} from 'react-dom/client';
    import {useAgentChatNativePermissionDiscovery,useAgentChatNativePermissionPreference} from '@/app/studio/_components/containers/useAgentChatNativePermissionState';
    import {StudioActionError} from '@/app/studio/_components/StudioActionError';
    import {CodevalancheStudioNativePermissionPicker as Picker} from '@/app/studio/_components/CodevalancheStudioNativePermissionPicker';
    import {startCodevalancheAgentStudioExternalRun} from '@/lib/agent/codevalancheAgentStudioClient';
    const f=window.__fixture; const reads=[],writes=[],runs=[],pending=[];
    window.notices=[];
    const json=value=>new Response(JSON.stringify(value),{status:200,headers:{'content-type':'application/json'}});
    const catalog={ok:true,harnessId:f.harnessId,providerSupported:true,profiles:f.profiles.map(id=>({id,description:null,allowed:true}))};
    window.fetch=async(url,options={})=>{
      url=String(url);
      if(url.includes('part=harness-mode'))return json({ok:true,harnessId:f.harnessId,mode:null});
      if(url.includes('/permissions?')){
        if(f.read==='failed')return new Response('{"error":"permission_discovery_failed"}',{status:503});
        if(f.read==='read')return json(catalog);
        return new Promise(resolve=>reads.push(()=>resolve(json(catalog))));
      }
      if(options.method==='PATCH'){writes.push([url.split('/').pop(),JSON.parse(options.body).permissionMode]);
        if(f.deferWrites)return new Promise(resolve=>pending.push(ok=>resolve(ok?json({}):new Response('{}',{status:503}))));
        return json({});}
      const body=options.body?JSON.parse(options.body):null;
      const input=body&&(body.toolInput??body.input??body);if(input?.nativePermission)runs.push(input);
      return new Response('{"error":"fixture"}',{status:500});
    };
    const modeOf=value=>({contractId:f.harnessId,value,native:{[f.field]:value}});
    const choice={driverId:f.driver,modelId:'fixture',harnessId:f.harnessId,connectionId:'account'};
    function Harness(){
      const [conversationId,open]=React.useState(f.start);
      const coordinator=conversationId==='coordinator';
      const input={selectedWorkspace:{id:'ws',rootDir:'C:/fixture'},composerDraftStorageSubject:{tenantId:'t',userId:'u'},conversationId,
        // What the conversation list was read with; it is not read again while the person moves around.
        conversation:conversationId==='draft-new'?null:{permissionMode:f.stored[conversationId]??null},workspaceModelPreference:null};
      const discovery=useAgentChatNativePermissionDiscovery({input,selectedChatModelId:f.model,selectedHarnessId:f.harnessId,selectedChatModelConnectionId:'account',
        selectedRunModelChoice:choice,chatModelOptions:[],modelAuthorityEpoch:'1',modelAuthorityIdentity:'account'});
      const owner=useAgentChatNativePermissionPreference({input,selectedHarnessId:f.harnessId,nativePermissionEntryPoint:'project',modelAuthorityIdentity:'account',discovery,
        coordinator,coordinatorOwn:coordinator});
      const latest=React.useRef(owner);latest.current=owner;
      window.__chat={open,pick:value=>owner.handleSelectNativePermission(modeOf(value)),
        read:how=>{f.read=how;discovery.permissionDiscovery.retry()},settleReads:()=>reads.splice(0).forEach(settle=>settle()),
        status:()=>discovery.permissionDiscovery.status,writes:()=>writes,settle:(index,ok)=>pending[index](ok),
        press:()=>owner.readNativePermissionForSubmit(),
        start:async(submitted,becomes)=>{
          const before=runs.length;
          const permission=await latest.current.finalizeNativePermissionForSubmit(becomes??conversationId,!!becomes,submitted?.value,()=>true,undefined,submitted);
          if(!permission)return null;
          await startCodevalancheAgentStudioExternalRun({workspaceRoot:'C:/fixture',workspaceId:'ws',conversationId:becomes??conversationId,prompt:'go',admissionKey:'k'+runs.length,
            selectedModelId:f.model,modelChoice:choice,nativePermission:permission}).catch(()=>{});
          return runs.length>before?runs.at(-1).nativePermission:null;
        },
        adopt:to=>{owner.adoptNativePermissionSelectionsForConversation(conversationId,to);open(to)}};
      return <div><output>{conversationId}</output><Picker harnessId={f.harnessId} catalog={discovery.nativePermissionCatalog} discoveryStatus={discovery.nativePermissionDiscoveryStatus}
        policyReady={discovery.permissionDiscovery.policyReady} vocabulary={discovery.permissionDiscovery.vocabulary} preferredProfileId={owner.nativePermissionPreferredProfileId}
        value={owner.nativePermission} reportedMode={f.reported?.[conversationId]??null} hasPendingSelection={owner.nativePermissionHasPendingSelection}
        harnessModeScope={{workspaceId:'ws',workspaceRoot:'C:/fixture',modelId:f.model,connectionId:'account'}} onChange={()=>{}}/>
        {owner.dismissPermissionSaveError && <StudioActionError message="studio.permissions.saveFailed" onDismiss={owner.dismissPermissionSaveError}/>}</div>;
    }createRoot(document.getElementById('root')).render(<Harness/>);`,
  stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + "\nexports.translateCodevalancheStudio=(key,values)=>key==='studio.permissions.saveFailed'?key:translate(key,values)",
    "components/ui/toast":"exports.showToast=({message})=>window.notices.push(message)",
    "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=>'ltr';exports.readCodevalancheTextDirection=()=>'ltr';",
    "lib/desktop/codevalancheDesktopRuntimeInventoryClient": "module.exports={scheduleCodevalancheDesktopRuntimeInventoryAfterFirstPaint:()=>()=>{},warmCodevalancheDesktopRuntimeInventory:async()=>({})};",
    "lib/ui/codevalancheStudioBackgroundReads": "module.exports={runAfterCodevalancheStudioBootAdmission:async run=>run()};",
    "app/studio/_components/boot/CodevalancheStudioFirstSurfaceReadiness": "module.exports={useCodevalancheStudioFirstSurfaceReadiness:()=>({identityAdmitted:true})};",
  },
})

async function mount(t: TestContext, harnessId: HarnessId, options: {
  read?: Read; start?: string; stored?: Record<string, string | null>; workspaceMode?: string; harnessMode?: Record<string, string>
  reported?: Record<string, unknown>; deferWrites?: boolean
} = {}) {
  const harness = HARNESSES[harnessId]
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message))
  t.after(() => assert.deepEqual(errors, []))
  await page.route("http://codevalanche.fixture/", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
  await page.goto("http://codevalanche.fixture/")
  await page.evaluate(({ harnessId, harness, options }) => {
    const permission = (value: string) => JSON.stringify({ contractId: harnessId, value, native: { [harness.field]: value } })
    if (options.workspaceMode) localStorage.setItem(`codevalanche-studio:workspace-native-permission:v1:t:u:ws:${encodeURIComponent("C:/fixture")}:${harnessId}`, permission(options.workspaceMode))
    if (options.harnessMode) localStorage.setItem("codevalanche-studio:harness-permission-mode:v1",
      JSON.stringify([[JSON.stringify([harnessId, "account", "C:/fixture"]), { harnessId, ...options.harnessMode }]]))
    Object.assign(window, { __fixture: { ...harness, harnessId, read: options.read ?? "read", start: options.start ?? "plain", stored: options.stored ?? {}, reported: options.reported, deferWrites:options.deferWrites } })
  }, { harnessId, harness, options })
  await page.addScriptTag({ content: await bundle() })
  await page.waitForSelector("output")
  const act = (step: string, ...values: unknown[]) => page.evaluate(([step, values]) => (window as any).__chat[step as string](...values as unknown[]), [step, values] as const)
  const status = (wanted: string) => page.waitForFunction(wanted => (window as any).__chat.status() === wanted, wanted)
  const button = () => page.getByTestId("codevalanche-native-permission-picker").innerText()
  const shows = async (mode: string, conversation?: string) => {
    const label = harness.labels[mode]!
    if (conversation) await page.waitForFunction(id => document.querySelector("output")?.textContent === id, conversation)
    await page.waitForFunction(label => (document.querySelector('[data-testid="codevalanche-native-permission-picker"]') as HTMLElement)?.innerText === label, label, { timeout: 3000 })
      .catch(async () => assert.equal(await button(), label))
  }
  /** Button and request agree. */
  const shownAndSent = async (mode: string, conversation?: string) => {
    await shows(mode, conversation)
    assert.deepEqual(await act("start", await act("press")), { contractId: harnessId, value: mode, native: { [harness.field]: mode } }, "the request carries the mode on the button")
  }
  const open = async (conversation: string, mode: string) => { await act("open", conversation); await shownAndSent(mode, conversation) }
  const pick = async (mode: string) => { await act("pick", mode); await shownAndSent(mode) }
  const read = async (how: Read) => { await act("read", how); await status(how === "read" ? "ready" : how === "failed" ? "error" : "loading") }
  await status({ read: "ready", failed: "error", loading: "loading" }[options.read ?? "read"])
  const notices=async()=>{
    assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"notices")),[], "no second message outside the composer")
    return page.getByRole("alert").allTextContents()
  }
  const settle=async(index:number,ok:boolean)=>{
    await page.waitForFunction(index=>Reflect.get(window,"__chat").writes().length>index,index)
    await act("settle",index,ok)
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
  }
  const reopen=async(stored?:Record<string,string>)=>{
    const fixture=await page.evaluate(()=>Reflect.get(window,"__fixture"))
    await page.reload()
    await page.evaluate(fixture=>Reflect.set(window,"__fixture",fixture),{...fixture,stored:stored??fixture.stored})
    await page.addScriptTag({content:await bundle()})
    await status("ready")
  }
  return { page, act, shows, shownAndSent, open, pick, read, status, harness, notices, settle, reopen }
}


for(const harnessId of Object.keys(HARNESSES) as HarnessId[]){
  const {strict,wide,full}=HARNESSES[harnessId]

  test(`${harnessId}: failed save warns, keeps this choice and cannot restore Full after a reload`, async t=>{
    const chat=await mount(t,harnessId,{stored:{plain:full},deferWrites:true})
    await chat.pick(strict)
    await chat.settle(0,false)
    const original=await chat.notices()
    await chat.page.getByRole("button",{name:"Dismiss"}).click()
    assert.deepEqual(await chat.notices(),[])
    await chat.shownAndSent(strict)
    await chat.reopen()
    assert.equal((await chat.act("press"))?.value,strict)
    await chat.shownAndSent(strict)
    assert.deepEqual(original,["studio.permissions.saveFailed"])
    assert.deepEqual(await chat.notices(),original)
  })

  test(`${harnessId}: a superseded save cannot clear the latest failed choice or report a stale failure`,async t=>{
    const chat=await mount(t,harnessId,{stored:{plain:full},deferWrites:true})
    await chat.pick(wide)
    await chat.pick(strict)
    await chat.settle(0,true)
    await chat.settle(1,false)
    assert.deepEqual(await chat.notices(),["studio.permissions.saveFailed"])
    await chat.pick(strict)
    assert.deepEqual(await chat.notices(),["studio.permissions.saveFailed"], "same choice is still unconfirmed during retry")
    await chat.pick(wide)
    await chat.settle(2,false)
    await chat.settle(3,true)
    assert.deepEqual(await chat.notices(),[])
    await chat.reopen({plain:wide})
    assert.deepEqual(await chat.notices(),[])
    await chat.shownAndSent(wide)
  })

  test(`${harnessId}: a background failure is reported only when returning to the affected conversation`,async t=>{
    const chat=await mount(t,harnessId,{stored:{plain:full,other:wide},deferWrites:true})
    await chat.pick(strict)
    await chat.open("other",wide)
    await chat.settle(0,false)
    await chat.shownAndSent(wide)
    assert.deepEqual(await chat.notices(),[])
    await chat.open("plain",strict)
    assert.deepEqual(await chat.notices(),["studio.permissions.saveFailed"])
  })
}

for (const harnessId of Object.keys(HARNESSES) as HarnessId[]) {
  const { strict, wide, full, ask } = HARNESSES[harnessId]

  test(`${harnessId}: no mode passes from one saved conversation to another, stricter or wider`, async t => {
    const chat = await mount(t, harnessId, { stored: { strict, wide, full } })
    await chat.pick(wide)
    await chat.open("strict", strict)
    await chat.open("full", full)
    await chat.pick(strict)
    await chat.open("wide", wide)
    await chat.open("plain", wide)
    // Lowered in this session: the mode the list was read with is never used again.
    await chat.open("full", strict)
    await chat.open("strict", strict)
    await chat.pick(full)
    await chat.open("plain", wide)
    await chat.open("strict", full)
    // A saved conversation with no mode of its own uses the remembered default, which is never Full.
    await chat.act("open", "unset")
    assert.equal((await chat.act("start", await chat.act("press"))).value, DEFAULT)
    await chat.act("open", "wide")
    await chat.pick(wide)
    await chat.open("unset", wide)
  })

  test(`${harnessId}: a New task follows the latest restricted pick, never Full, and keeps its mode as a conversation`, async t => {
    const chat = await mount(t, harnessId, { stored: { full } })
    await chat.pick(wide)
    await chat.open("draft-new", wide)
    await chat.act("adopt", "born")
    await chat.shownAndSent(wide, "born")
    await chat.open("plain", wide)
    await chat.pick(strict)
    await chat.open("born", wide)
    // Full on a New task that is left takes away no other conversation's own pick.
    await chat.act("open", "draft-new")
    await chat.shownAndSent(strict, "draft-new")
    await chat.pick(full)
    await chat.open("plain", strict)
    await chat.act("open", "draft-new")
    assert.equal((await chat.act("start", await chat.act("press"))).value, DEFAULT, "nothing picked: the CLI's own setting, as before")
  })

  for (const how of ["loading", "failed"] as const) {
    test(`${harnessId}, list ${how}: a restricted mode is sent as shown; a wider one shows and sends asking until the list is read`, async t => {
      const chat = await mount(t, harnessId, { read: how, start: "strict", stored: { strict, wide, full, custom: "team-profile" } })
      await chat.shownAndSent(strict)
      for (const conversation of ["wide", "full", "custom"]) await chat.open(conversation, ask)
      assert.deepEqual(await chat.act("writes"), [], "nothing is saved over the person's choice")
      await chat.read("read")
      await chat.open("wide", wide)
      await chat.open("full", full)
      await chat.open("strict", strict)
    })

    test(`${harnessId}, list ${how}: a restricted mode picked in this session is sent as shown`, async t => {
      const chat = await mount(t, harnessId, { stored: { plain: wide } })
      await chat.pick(strict)
      await chat.read(how)
      await chat.shownAndSent(strict)
    })
  }

  test(`${harnessId}: the list read after the click never widens that Send, and the conversation is saved with the person's choice`, async t => {
    const chat = await mount(t, harnessId, { read: "loading", start: "draft-new", workspaceMode: wide })
    await chat.shows(ask, "draft-new")
    const pressed = await chat.act("press") as { value: string }
    assert.equal(pressed.value, ask)
    await chat.act("settleReads"); await chat.status("ready"); await chat.shows(wide)
    assert.equal((await chat.act("start", pressed, "born")).value, ask, "sent as the button read at the click")
    assert.deepEqual(await chat.act("writes"), [["born", wide]], "the stricter mode is not the conversation's")
    // The same, with the list still unread when the conversation is saved.
    await chat.read("loading")
    assert.equal((await chat.act("start", await chat.act("press"), "other")).value, ask)
    assert.deepEqual((await chat.act("writes")).at(-1), ["other", wide])
  })
}

test("the CLI's own setting bounds what is sent while its list is unread", async t => {
  const stored = { wide: "acceptEdits", full: "bypassPermissions" }
  const strictest = await mount(t, "claude-code", { read: "failed", start: "wide", stored, harnessMode: { modeId: "plan" } })
  await strictest.shownAndSent("plan")
  const wider = await mount(t, "claude-code", { read: "loading", start: "full", stored, harnessMode: { modeId: "acceptEdits" } })
  await wider.shownAndSent("acceptEdits")
  await wider.open("wide", "acceptEdits")
})

test("the last run's report of the CLI's own mode does not cover the mode the next message carries", async t => {
  const chat = await mount(t, "claude-code", { workspaceMode: "acceptEdits", reported: { plain: { harnessId: "claude-code", modeId: "plan" } } })
  await chat.shownAndSent("acceptEdits")
})

test("the Coordinator's own chat reads no other chat's pick, and is not confined while the list is unread", async t => {
  const chat = await mount(t, "claude-code", { stored: { coordinator: "manual" } })
  await chat.pick("acceptEdits")
  for (const how of ["read", "failed"] as const) {
    await chat.act("open", "coordinator")
    await chat.read(how)
    assert.equal((await chat.act("start", await chat.act("press"))).value, DEFAULT)
  }
})
