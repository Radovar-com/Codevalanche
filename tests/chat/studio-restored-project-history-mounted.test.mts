import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("Back after another project's autosave restores the original launch thread even with identical titles", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "next/navigation": `
        const React=require('react')
        const {AppRouterContext}=require('next/dist/shared/lib/app-router-context.shared-runtime')
        const router={refresh(){},push(){throw Error('unexpected document navigation')}}
        exports.useRouter=()=>React.useContext(AppRouterContext)||router
        // The same History notifications used by Next's useSearchParams.
        const subscribe=notify=>{
          window.addEventListener('popstate',notify)
          window.addEventListener('historychange',notify)
          return ()=>{window.removeEventListener('popstate',notify);window.removeEventListener('historychange',notify)}
        }
        exports.useSearchParams=()=>new URLSearchParams(React.useSyncExternalStore(subscribe,()=>location.search))
      `,
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/codevalanche/session/useCodevalancheSession": "exports.useCodevalancheSession=()=>({authorized:true,session:window.subject,sessionGeneration:1})",
      "app/studio/_components/CodevalancheStudioShell": `
        const React=require('react')
        const {useRouter}=require('next/navigation')
        const {useCodevalancheSessionSnapshotSource}=require('@/app/studio/_components/containers/useCodevalancheSessionSnapshotSource')
        const {useCodevalancheSessionAutosave}=require('@/app/studio/_components/containers/useCodevalancheSessionAutosave')
        const {buildStudioConversationHref}=require('@/app/studio/_components/codevalancheStudioConversationData')
        const {formatCodevalancheConversationMarkdownLink}=require('@/lib/codevalanche/workspace/codevalancheConversationLink')
        exports.CodevalancheStudioShell=({selected,composerDraftStorageSubject:subject})=>{
          const router=useRouter()
          const {workspace,selectedConversationId:conversationId,conversationSummaries}=selected
          const content=useCodevalancheSessionSnapshotSource({subject,workspaceId:workspace.id,conversationId,workspaceLabel:workspace.name,
            workspaceRoot:workspace.rootDir,modelAuthorityIdentity:'test'})
          useCodevalancheSessionAutosave({writerId:'synthetic-writer',content})
          const row=conversationSummaries.find(c=>c.id===conversationId)
          return React.createElement('main',null,
            React.createElement('button',{onClick:()=>router.push(buildStudioConversationHref('b','thread-b'))},'Open second'),
            React.createElement('output',{'data-workspace':workspace.id,'data-thread':conversationId,
              'data-link':formatCodevalancheConversationMarkdownLink({conversationId,title:row.title})},content?.draft?.body||''))
        }
      `,
    },
    entry: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {StaticStudioHistoryNavigation} from '@/desktop/studio-static/components/StaticStudioHistoryNavigation'
      import {CodevalancheStudioClientBootstrap} from '@/app/studio/_components/boot/CodevalancheStudioClientBootstrap'
      import {buildStudioChatComposerDraft,writeStoredComposerDraftState} from '@/app/studio/_components/containers/studioComposerDraftStorage'
      history.replaceState(null,'','/studio')
      for(const method of ['pushState','replaceState']){
        const original=history[method].bind(history)
        history[method]=(...args)=>{original(...args);window.dispatchEvent(new Event('historychange'))}
      }
      window.subject={tenantId:'tenant-fixture',userId:'user-fixture'}
      const workspaces=['b','a'].map(id=>({id,name:'Same project',slug:id,templateId:'general_code_project',brief:'',rootDir:'C:/private-fixture/'+id}))
      const rows=id=>['other-'+id,'thread-'+id].map(key=>({id:key,workspaceId:id,title:'Same thread'}))
      window.saved={project:{workspaceId:'a'},conversationId:'thread-a'}
      window.requests=[]
      writeStoredComposerDraftState(window.subject,'a','thread-a',buildStudioChatComposerDraft({
        body:'private-fixture-draft',attachments:[],attachmentBatchId:'batch',workspaceRevision:'rev',modelId:'fixture',reasoningEffort:null,mode:'ask'
      }))
      window.fetch=async (url,init)=>{
        const {pathname,searchParams}=new URL(url,location.href)
        const method=init?.method||'GET'
        requests.push({url,method})
        const reply=data=>Response.json({ok:true,...data})
        if(method==='PUT'&&pathname==='/api/codevalanche-desktop/session-recovery/snapshot'){
          window.saved=JSON.parse(init.body)
          return reply({state:'saved',revision:saved.revision,savedAt:saved.savedAt})
        }
        if(method!=='GET') throw Error('unexpected write')
        if(pathname.endsWith('/session-recovery'))return reply({configured:true,plan:{session:saved}})
        if(pathname.endsWith('/workspaces'))return reply({workspaces})
        const workspace=workspaces.find(w=>pathname.split('/')[4]===w.id)
        if(!workspace)throw Error('unexpected route '+url)
        if(pathname.endsWith('/conversations'))return reply({conversations:rows(workspace.id)})
        if(pathname.endsWith('/conversation'))return reply({slice:{selectedConversationId:searchParams.get('conversationId'),selectedConversationArchived:false,conversationReport:{workspaceId:workspace.id,conversationId:searchParams.get('conversationId'),entries:[],entryTotal:0,promptPresets:[]},agentLoopHistory:[]}})
        return reply({workspace,studioModelPreference:null})
      }
      createRoot(document.getElementById('root')).render(<StaticStudioHistoryNavigation><CodevalancheStudioClientBootstrap parallelReads/></StaticStudioHistoryNavigation>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const state = () => page.evaluate(() => {
    const output = document.querySelector("output")!
    return [output.dataset.workspace, output.dataset.thread, output.dataset.link, output.textContent]
  })
  const expected = ["a", "thread-a", "[Same thread](codevalanche://conversation/thread-a)", "private-fixture-draft"]
  await page.waitForSelector("output", { state: "attached", timeout: 5000 })
  assert.deepEqual(await state(), expected)
  assert.equal(new URL(page.url()).search, "")
  const length = await page.evaluate(() => history.length)
  await page.getByRole("button", { name: "Open second" }).click()
  await page.waitForFunction(() => Reflect.get(window, "saved").conversationId === "thread-b", undefined, { timeout: 5000 })
  assert.deepEqual(await state(), ["b", "thread-b", "[Same thread](codevalanche://conversation/thread-b)", ""])
  assert.equal(await page.evaluate(() => history.length), length + 1)
  await page.goBack()
  await page.waitForFunction(() => Reflect.get(window, "requests").filter((r: {url:string}) => r.url.includes("/conversation?")).length >= 3, undefined, { timeout: 5000 })
  const transcript = await page.evaluate(() => Reflect.get(window, "requests").filter((r: {url:string}) => r.url.includes("/conversation?")).at(-1).url)
  t.diagnostic("Back read " + transcript)
  assert.match(transcript, /workspaces\/a\/conversation\?.*conversationId=thread-a/)
  await page.waitForFunction(() => document.querySelector("output")?.dataset.thread === "thread-a", undefined, { timeout: 3000 })
  assert.deepEqual(await state(), expected)
  assert.equal(new URL(page.url()).search, "?workspaceId=a&conversationId=thread-a")
  await page.goForward()
  await page.waitForSelector('[data-thread="thread-b"]', { state: "attached", timeout: 5000 })
  assert.deepEqual(await state(), ["b", "thread-b", "[Same thread](codevalanche://conversation/thread-b)", ""])
  const requests = await page.evaluate(() => Reflect.get(window, "requests")) as {method:string;url:string}[]
  assert.deepEqual(requests.filter(r => r.method !== "GET" && !(r.method === "PUT" && r.url.endsWith("/session-recovery/snapshot"))), [])
  assert.deepEqual(errors, [])

  await t.test("Back while B is pending cancels its read and preserves A's private draft", async t => {
    const { page, errors } = await openCodevalancheChromiumBundle(t, script)
    await page.waitForSelector('[data-thread="thread-a"]')
    await page.evaluate(() => {
      const read = window.fetch
      window.fetch = async (url, init) => {
        if (String(url).includes("/b/conversation?")) {
          Reflect.set(window, "pending", init?.signal)
          await new Promise<void>(resolve => Reflect.set(window, "release", resolve))
        }
        return read(url, init)
      }
    })
    await page.getByRole("button", { name: "Open second" }).click()
    await page.waitForFunction(() => !!Reflect.get(window, "pending"), undefined, { timeout: 5000 })
    await page.goBack()
    await page.waitForFunction(() => Reflect.get(window, "pending").aborted, undefined, { timeout: 5000 })
    await page.evaluate(async () => {
      Reflect.get(window, "release")()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    assert.equal(new URL(page.url()).search, "?workspaceId=a&conversationId=thread-a")
    assert.equal(await page.locator('[data-thread="thread-a"]').textContent(), "private-fixture-draft")
    assert.equal(await page.evaluate(() => Reflect.get(window, "saved").conversationId), "thread-a")
    assert.deepEqual(errors, [])
  })

  await t.test("a refused history replacement cannot swallow the project switch", async t => {
    const { page, errors } = await openCodevalancheChromiumBundle(t, script)
    await page.waitForSelector('[data-thread="thread-a"]')
    await page.evaluate(() => {
      history.replaceState = () => {
        Reflect.set(window, "refused", true)
        throw new DOMException("History unavailable", "SecurityError")
      }
    })
    await page.getByRole("button", { name: "Open second" }).click()
    await page.waitForSelector('[data-thread="thread-b"]', { state: "attached", timeout: 5000 })
    assert.equal(await page.evaluate(() => Reflect.get(window, "refused")), true)
    assert.equal(new URL(page.url()).search, "?workspaceId=b&conversationId=thread-b")
    assert.deepEqual(errors, [])
  })
})
