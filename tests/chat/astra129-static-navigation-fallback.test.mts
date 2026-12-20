import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const fixture = () => buildCodevalancheChromiumBundle({
  entry: `
    import React from 'react';
    import {codevalancheHeldAsks} from '@/lib/client-runtime/codevalancheHeldAsks.ts';
    globalThis.asks = codevalancheHeldAsks;
    import {createRoot} from 'react-dom/client';
    import {flushSync} from 'react-dom';
    import {useRouter} from 'next/navigation';
    import {CodevalancheStudioClientBootstrap} from '@/app/studio/_components/boot/CodevalancheStudioClientBootstrap';
    import {CodevalancheStudioStaticNavigationProvider} from '@/app/studio/_components/boot/CodevalancheStudioStaticNavigationProvider';
    globalThis.loads=[];globalThis.shellMounts=0;globalThis.failNext=false;globalThis.pushes=[];globalThis.replacements=[];globalThis.nativeRefreshes=0;globalThis.sliceReads=0;
    globalThis.params=new URLSearchParams('workspaceId=w&conversationId=a');history.replaceState({},'', '/studio?'+globalThis.params);
    globalThis.fetch=async url=>{globalThis.sliceReads++;if(globalThis.sliceReads>5)return new Promise(()=>{});return new Response(JSON.stringify({ok:false,error:'not found'}),{status:404})};
    const root=createRoot(document.getElementById('root'));
    function Overlay(){globalThis.overlayRefresh=useRouter().refresh;return <button onClick={globalThis.overlayRefresh}>Overlay refresh</button>}
    globalThis.render=()=>flushSync(()=>root.render(<CodevalancheStudioStaticNavigationProvider refreshScope><CodevalancheStudioClientBootstrap/><Overlay/></CodevalancheStudioStaticNavigationProvider>));
    globalThis.route=search=>{globalThis.params=new URLSearchParams(search);history.replaceState({},'', '/studio?'+globalThis.params);globalThis.render()};
    globalThis.dispose=()=>flushSync(()=>root.unmount());globalThis.render();globalThis.__ready=true;
  `,
  stubsBySpec: {
    "next/navigation": `
      const React=require('react');const {AppRouterContext}=require('next/dist/shared/lib/app-router-context.shared-runtime');
      const router={refresh:()=>globalThis.nativeRefreshes++,replace:href=>{globalThis.replacements.push(href);globalThis.route(href.split('?')[1]||'')},push:href=>{globalThis.pushes.push(href);globalThis.route(href.split('?')[1]||'')}};
      exports.useSearchParams=()=>globalThis.params;exports.usePathname=()=>'/studio';exports.useRouter=()=>React.useContext(AppRouterContext)||router;exports.notFound=()=>null;
    `,
  },
  stubsByModule: {
    "lib/codevalanche/session/useCodevalancheSession": `exports.useCodevalancheSession=()=>({authorized:true,session:{tenantId:'t',userId:'u'},sessionGeneration:1})`,
    "lib/localization/codevalancheStudioLocalization": `exports.translateCodevalancheStudio=key=>key;exports.useCodevalancheStudioLocalization=()=>({t:key=>key});`,
    "app/studio/_components/boot/loadCodevalancheStudioBootstrap": `
      exports.loadCodevalancheStudioBootstrap=async input=>{
        globalThis.loads.push(input.searchParams.toString());
        if(globalThis.failNext){globalThis.failNext=false;throw new Error('temporarily unavailable')}
        if(globalThis.loads.length>1&&input.searchParams.get('conversationId')==='b')return {kind:'redirect',href:'/studio?workspaceId=w'};
        const draft=input.searchParams.get('conversationId')==='draft-new';
        if(draft)await new Promise(resolve=>{globalThis.releaseDraft=resolve});
        return {kind:'ready',props:{composerDraftStorageSubject:{tenantId:'t',userId:'u'},workspaces:[{id:'w'}],selected:{workspace:{id:'w'},selectedConversationId:draft?'draft-new':'a',selectedConversationArchived:false,conversationSummaries:[{id:'a'},{id:'b'}],conversationReport:{entries:[],entryTotal:0,promptPresets:[]},agentLoopHistory:[],startProvenance:null},initialTab:'preview'}};
      };
    `,
    // Retain the actual bounded cache and its failed-slice navigation fallback.
    "app/studio/_components/CodevalancheStudioShell": `
      const React=require('react');const {useRouter}=require('next/navigation');const {useStudioConversationResourceOwner}=require('@/app/studio/_components/useStudioConversationResourceOwner');
      exports.CodevalancheStudioShell=props=>{React.useLayoutEffect(()=>{globalThis.shellMounts++},[]);globalThis.activeShellPush=useRouter().push;const state=useStudioConversationResourceOwner({initialSelected:props.selected,serverSelected:props.selected,composerDraftStorageSubject:props.composerDraftStorageSubject,router:useRouter()});
        return React.createElement('output',{'data-draft-pending':!!state.pendingDraftNavigation},state.selected?.selectedConversationId)};
    `,
  },
})

test("a same-project draft covers the previous owner until selection, but not on Back or refresh", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  const owner = page.locator("output")
  const draft = "workspaceId=w&conversationId=draft-new&projectScoped=1"
  await owner.waitFor()
  await page.evaluate(search => globalThis.route(search), draft)
  await page.waitForFunction(() => !!globalThis.releaseDraft)
  assert.equal(await owner.textContent(), "a")
  assert.equal(await owner.getAttribute("data-draft-pending"), "true")
  await page.evaluate(() => { globalThis.route("workspaceId=w&conversationId=a"); globalThis.releaseDraft() })
  assert.equal(await owner.getAttribute("data-draft-pending"), "false")
  await page.evaluate(search => { globalThis.releaseDraft = null; globalThis.route(search) }, draft)
  await page.waitForFunction(() => !!globalThis.releaseDraft)
  await page.evaluate(() => globalThis.releaseDraft())
  await page.waitForFunction(() => document.querySelector("output")?.textContent === "draft-new")
  await page.evaluate(() => { globalThis.releaseDraft = null; globalThis.overlayRefresh() })
  await page.waitForFunction(() => !!globalThis.releaseDraft)
  assert.equal(await owner.getAttribute("data-draft-pending"), "false")
  await page.evaluate(() => globalThis.releaseDraft())
  assert.equal(await page.evaluate(() => globalThis.shellMounts), 1)
  assert.deepEqual(errors, [])
})

test("opening a new thread yields the two browser polls until selection settles or is abandoned", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  const draft = "workspaceId=w&conversationId=draft-new&projectScoped=1"
  await page.locator("output").waitFor()
  await page.evaluate(() => {
    globalThis.released = []
    globalThis.registerPolls = () => {
      for (const kind of ["agent", "consent"]) {
        const remove = globalThis.asks.hold(() => { globalThis.released.push(kind); remove() })
      }
    }
    globalThis.registerPolls()
  })
  await page.evaluate(search => globalThis.route(search), draft)
  await page.waitForFunction(() => !!globalThis.releaseDraft)
  assert.deepEqual(await page.evaluate(() => globalThis.released), ["agent", "consent"])
  assert.equal(await page.evaluate(() => !!globalThis.asks.whenClear()), true)

  // Back must release the polls even when the previous load ignores its abort.
  await page.evaluate(() => globalThis.route("workspaceId=w&conversationId=a"))
  await page.waitForFunction(() => !globalThis.asks.whenClear())
  await page.evaluate(search => {
    globalThis.releaseDraft()
    globalThis.releaseDraft = null
    globalThis.registerPolls()
    globalThis.route(search)
  }, draft)
  await page.waitForFunction(() => !!globalThis.releaseDraft)
  assert.deepEqual(await page.evaluate(() => globalThis.released), ["agent", "consent", "agent", "consent"])
  await page.evaluate(() => globalThis.releaseDraft())
  await page.waitForFunction(() => document.querySelector("output")?.textContent === "draft-new")
  assert.equal(await page.evaluate(() => !!globalThis.asks.whenClear()), false)

  // An unrelated refresh of the current selection must leave the polls alone.
  await page.evaluate(() => {
    globalThis.registerPolls()
    globalThis.releaseDraft = null
    globalThis.overlayRefresh()
  })
  await page.waitForFunction(() => !!globalThis.releaseDraft)
  assert.equal(await page.evaluate(() => globalThis.released.length), 4)
  assert.equal(await page.evaluate(() => !!globalThis.asks.whenClear()), false)
  await page.evaluate(() => globalThis.releaseDraft())
  assert.deepEqual(errors, [])
})

test("Astra129 failed live slice falls back to authoritative bootstrap and removes the deleted route", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  page.setDefaultTimeout(5000)
  await page.waitForFunction(() => document.querySelector("output")?.textContent === "a")
  await page.evaluate(() => globalThis.route("workspaceId=w&conversationId=b"))
  await page.waitForFunction(() => globalThis.replacements.includes("/studio?workspaceId=w"))
  assert.ok(await page.evaluate(() => globalThis.loads.includes("workspaceId=w&conversationId=b")))
  const observed = await page.evaluate(() => ({ slices: globalThis.sliceReads, loads: globalThis.loads, pushes: globalThis.pushes, replacements: globalThis.replacements }))
  assert.ok(observed.slices <= 2, `failed resource reads must not loop: ${JSON.stringify(observed)}`)
  assert.deepEqual(errors, [])
})

test("Astra129 an overlay outside the shell refreshes the static API selection at the same URL", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  page.setDefaultTimeout(5000)
  await page.waitForFunction(() => globalThis.loads.length === 1)
  await page.getByRole("button", { name: "Overlay refresh" }).click()
  await page.waitForFunction(() => globalThis.loads.length === 2)
  assert.equal(await page.evaluate(() => globalThis.nativeRefreshes), 0)
  assert.deepEqual(errors, [])
})


test("Astra129 static navigation forwards a mounted async push and fences the retired owner", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.waitForFunction(() => document.querySelector("output")?.textContent === "a")
  await page.evaluate(async () => {
    const push = globalThis.activeShellPush
    await Promise.resolve()
    push("/studio?workspaceId=other")
  })
  assert.ok(await page.evaluate(() => globalThis.pushes.includes("/studio?workspaceId=other")))
  await page.waitForFunction(() => document.querySelector("output") !== null)
  await page.evaluate(async () => {
    const push = globalThis.activeShellPush
    globalThis.dispose()
    await Promise.resolve()
    push("/studio?workspaceId=retired")
  })
  assert.equal(await page.evaluate(() => globalThis.pushes.includes("/studio?workspaceId=retired")), false)
  assert.deepEqual(errors, [])
})


test("Astra129 a failed refresh exposes recovery inside the clipped viewport and keeps the run owner mounted", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.addStyleTag({ content: '#root{position:relative;height:240px;overflow:hidden} output{display:block;height:100%}.relative{position:relative}.h-full{height:100%}.absolute{position:absolute}.inset-0{inset:0}' })
  await page.waitForFunction(() => document.querySelector("output")?.textContent === "a")
  await page.evaluate(() => { globalThis.failNext = true; globalThis.overlayRefresh() })
  await page.getByRole("alert").waitFor()
  const visible = await page.evaluate(() => {
    const viewport = document.getElementById('root').getBoundingClientRect()
    const alert = document.querySelector('[role=alert]').getBoundingClientRect()
    return alert.top >= viewport.top && alert.bottom <= viewport.bottom
  })
  assert.equal(visible, true, "the retry action must be on screen above the retained full-height shell")
  assert.equal(await page.evaluate(() => globalThis.shellMounts), 1)
  await page.getByRole("button", { name: "studio.core.tryAgain" }).click()
  await page.waitForFunction(() => globalThis.loads.length === 3)
  await page.waitForFunction(() => document.querySelector('[role=alert]') === null)
  assert.equal(await page.evaluate(() => globalThis.shellMounts), 1)
  assert.deepEqual(errors, [])
})
