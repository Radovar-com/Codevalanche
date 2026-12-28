import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { projectWorkspaceArtifacts, workspaceArtifactRecordKey } from "../../lib/codevalanche/workspace/workspaceArtifactsModel.ts"

// 22 Dec 2026: two agents that each wrote `raport.html` made two results. The list, the choice,
// the preview and "open" keep them apart; a late answer for one never shows under the other.

const row = (conversationId: string, path: string, createdAt: string, fromAgentCopy = false) =>
  ({ path, conversationId, agent: "codex", createdAt, missing: false, modifiedAt: createdAt, size: 10, ...(fromAgentCopy ? { fromAgentCopy } : {}) })
const documents = [
  row("chat-a", "raport.html", "2026-12-22T10:00:00Z", true),
  row("chat-b", "raport.html", "2026-12-22T11:00:00Z", true),
  row("chat-a", "raport.html", "2026-12-22T09:00:00Z"),
  row("chat-b", "Raport.html", "2026-12-22T08:00:00Z"),
]

test("rules: a result is its place and its path; the project's file stays one, and letters keep their case", () => {
  const keys = projectWorkspaceArtifacts([...documents, row("chat-c", "raport.html", "2026-12-22T12:00:00Z")], "main").map(workspaceArtifactRecordKey)
  assert.equal(new Set(keys).size, 4)
  assert.deepEqual([...keys].sort(), [JSON.stringify(["chat-a", "raport.html"]), JSON.stringify(["chat-b", "raport.html"]), "Raport.html", "raport.html"].sort())
  assert.equal(projectWorkspaceArtifacts(documents, "chat-a")[0]!.conversationId, "chat-a")
})

test("two raport.html open, stay chosen and open outside each as itself, also when an answer comes late", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioPageFrame": `const React=require("react");exports.CodevalancheStudioPageFrame=props=>React.createElement("div",{"data-testid":"preview"},props.source);`,
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioArtifactsPane} from '@/app/studio/_components/CodevalancheStudioArtifactsPane';
      import {CodevalancheStudioArtifactsProvider,useStudioArtifacts} from '@/app/studio/_components/CodevalancheStudioArtifactsContext';
      window.__posts=[];window.__held=[];window.__hold=null;
      window.fetch=async(url,init)=>{
        const query=new URL(String(url),'http://studio.local').searchParams;
        const json=value=>new Response(JSON.stringify(value),{status:200,headers:{'content-type':'application/json'}});
        if(init?.method==='POST'){window.__posts.push(JSON.parse(init.body));return json({ok:true})}
        const path=query.get('path');
        if(!path)return json({ok:true,workspaceId:'w1',documents:${JSON.stringify(documents)},pages:[],boards:[],canOpenExternally:true});
        const from=query.get('artifactFromCopy')?query.get('artifactConversationId'):'project';
        const answer=json({ok:true,workspaceId:'w1',document:{path,kind:'html',title:path,missing:false,modifiedAt:null,content:'made by '+from+' in '+path}});
        if(window.__hold===from)await new Promise(done=>window.__held.push(done));
        return answer;
      };
      const noop=()=>{};
      createRoot(document.getElementById('root')).render(<CodevalancheStudioArtifactsProvider workspaceId="w1" workspaceRoot="/repo" conversationId="main" visible paneOpen onOpen={noop} onShowInFiles={noop}>
        <CodevalancheStudioArtifactsPane controls={null}/></CodevalancheStudioArtifactsProvider>);
      window.__ready=true;
    `,
  }), { viewport: { width: 900, height: 700 } })
  const copy = (chat: string) => page.locator(`[data-testid="artifact-row"][data-artifact-key='${JSON.stringify([chat, "raport.html"])}']`)
  const preview = page.getByTestId("preview")
  const back = () => page.getByTestId("artifacts-breadcrumb").getByRole("button").first().click()
  await page.getByTestId("artifact-row").nth(3).waitFor()
  assert.equal(await page.getByTestId("artifact-row").count(), 4)
  const said = async (text: string) => { await page.getByText(text, { exact: true }).waitFor(); assert.equal(await preview.count(), 1) }

  await copy("chat-a").getByRole("button").first().click()
  await said("made by chat-a in raport.html")
  await page.getByTestId("artifacts-open-default").click()
  await back()
  await copy("chat-b").getByRole("button").first().click()
  await said("made by chat-b in raport.html")
  await page.getByTestId("artifacts-open-default").click()
  await page.waitForFunction(() => (window as any).__posts.length === 2)
  assert.deepEqual(await page.evaluate(() => (window as any).__posts.map((post: any) => [post.path, post.artifactConversationId, post.artifactFromCopy])),
    [["raport.html", "chat-a", "1"], ["raport.html", "chat-b", "1"]])

  // A's answer is held; B is chosen meanwhile; A's late answer changes nothing.
  await back()
  await page.evaluate(() => { (window as any).__hold = "chat-a" })
  await copy("chat-a").getByRole("button").first().click()
  await page.waitForFunction(() => (window as any).__held.length > 0)
  assert.equal(await preview.count(), 0, "never B's page under A's name")
  await back()
  await copy("chat-b").getByRole("button").first().click()
  await said("made by chat-b in raport.html")
  await page.evaluate(() => { (window as any).__held.forEach((done: () => void) => done()) })
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  await said("made by chat-b in raport.html")
  assert.deepEqual(errors, [])
})

test("a copy's row names the thread it is from, in its own words when the project knows them", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioArtifactsPane} from '@/app/studio/_components/CodevalancheStudioArtifactsPane';
      import {CodevalancheStudioArtifactsProvider} from '@/app/studio/_components/CodevalancheStudioArtifactsContext';
      window.fetch=async()=>new Response(JSON.stringify({ok:true,workspaceId:'w1',documents:${JSON.stringify([...documents, row("chat-c", "raport.html", "2026-12-22T07:00:00Z", true)])},pages:[],boards:[],canOpenExternally:true}),{status:200,headers:{'content-type':'application/json'}});
      const noop=()=>{};
      createRoot(document.getElementById('root')).render(<CodevalancheStudioArtifactsProvider workspaceId="w1" workspaceRoot="/repo" conversationId="main" visible paneOpen onOpen={noop} onShowInFiles={noop}
        conversations={[{id:'chat-a',title:'Bold landing page'},{id:'chat-b',title:'Quiet landing page'},{id:'chat-c',title:'Quiet landing page'}]}>
        <CodevalancheStudioArtifactsPane controls={null}/></CodevalancheStudioArtifactsProvider>);
      window.__ready=true;
    `,
  }), { viewport: { width: 900, height: 700 } })
  await page.getByTestId("artifact-row").nth(4).waitFor()
  for (const words of ["codex · Bold landing page", "codex · Quiet landing page · #1", "codex · Quiet landing page · #2"]) assert.equal(await page.getByText(words, { exact: true }).count(), 1, words)
  assert.equal(await page.getByText("codex", { exact: true }).count(), 2, "the project's own files keep only their author")
  assert.deepEqual(errors, [])
})

test("return restores only the verified thread, owner, agent copy, scroll, comparison digests and page version", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react'; import {createRoot} from 'react-dom/client'
      import {CodevalancheStudioArtifactsView} from '@/app/studio/_components/CodevalancheStudioArtifactsPane'
      import {useCodevalancheStudioArtifacts} from '@/app/studio/_components/useCodevalancheStudioArtifacts'
      const docs=${JSON.stringify(documents.slice(0,2))}.map(row=>({...row,path:"report.md"}))
      window.fetch=async url=>{
        const q=new URL(url,location.href).searchParams,path=q.get('path')
        const base={workspaceId:q.get("expectedWorkspaceId"),ok:true,canOpenExternally:false}
        if(path)return Response.json({...base,document:{path,kind:"markdown",title:path,size:3000,missing:false,modifiedAt:null,
          content:("PRIVATE CANARY "+q.get("artifactConversationId")+"\\n\\n").repeat(100)}})
        return Response.json({...base,documents:window.removed?docs.slice(1):docs,
          pages:[{pageId:'4f6c3d4e-1f2a-4b5c-8d9e-0a1b2c3d4e5f',title:'Rates',latestVersion:4}]})
      }
      const root=createRoot(document.getElementById("root"))
      function App(p){
        const s=window.s=useCodevalancheStudioArtifacts({...p,workspaceRoot:'/test',tenantId:'tenant',visible:true,onOpen(){},onShowInFiles(){}})
        return s.selected?<CodevalancheStudioArtifactsView state={s} controls={null}/>:<p>{s.phase}</p>
      }
      window.visit=(c='main',userId='owner',workspaceId='w1',key=1)=>root.render(<App key={key} userId={userId} conversationId={c} workspaceId={workspaceId}/>)
      window.visit();window.__ready=true
    `,
  }), { initialCss: '[data-testid=codevalanche-studio-file-markdown-preview], [data-testid=artifact-source]{max-height:120px;overflow:auto;white-space:pre-wrap}' })
  page.setDefaultTimeout(4500)
  const ready = () => page.waitForFunction(() => (window as any).s?.phase === "ready")
  const visit = async (...args: (string|number)[]) => {
    await page.evaluate(args => (window as any).visit(...args), args)
    await page.waitForFunction(c => (window as any).s.conversationId === c, args[0] ?? "main")
    await ready()
  }
  await ready()
  await page.evaluate(() => {const {s}=window as any; s.open("report.md",s.documents.find((r: any) => r.conversationId==="chat-a"))})
  const md = page.getByTestId("codevalanche-studio-file-markdown-preview")
  await md.waitFor()
  await md.evaluate(el => {el.scrollTop=405;el.dispatchEvent(new Event('scroll'))})
  await visit("elsewhere")
  assert.equal(await page.evaluate(() => (window as any).s.selected), null)
  await visit("main")
  await md.waitFor()
  assert.match(await md.innerText(), /chat-a/)
  assert.equal(await md.evaluate(el => el.scrollTop),405)
  await page.getByText("Markdown", {exact:true}).click()
  const source = page.getByTestId("artifact-source")
  await source.evaluate(el=>{el.scrollTop=278;el.dispatchEvent(new Event('scroll'))})
  await visit("elsewhere")
  await visit("main","owner","w1",2)
  await source.waitFor()
  assert.equal(await source.evaluate(el=>el.scrollTop),278)
  assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes("PRIVATE CANARY"))
  await visit("main","other","w1",3)
  assert.equal(await page.evaluate(()=>(window as any).s.selected),null)
  await visit("main","owner","w2",4)
  assert.equal(await page.evaluate(()=>(window as any).s.selected),null)
  await visit("main","owner","w1",5)
  await source.waitFor()
  await page.evaluate(()=>{const {s}=window as any;s.compare({a:{row:s.documents.find((r: any)=>r.conversationId==="chat-a"),version:"a".repeat(64),seen:"c".repeat(64)},b:{row:s.documents.find((r: any)=>r.conversationId==="chat-b"),version:null},chosen:"b"})})
  await page.waitForFunction(()=>(window as any).s.comparison)
  await visit("other")
  assert.equal(await page.evaluate(()=>(window as any).s.comparison),null)
  await visit()
  await page.waitForFunction(()=>(window as any).s.comparison)
  assert.deepEqual(await page.evaluate(()=>{const {a,b,chosen}=(window as any).s.comparison;return [a.row.conversationId,a.version,a.seen,b.row.conversationId,b.version,chosen]}),
    ["chat-a","a".repeat(64),"c".repeat(64),"chat-b",null,"b"])
  await visit("other")
  await page.evaluate(()=>{(window as any).removed=true})
  await visit()
  assert.equal(await page.evaluate(()=>(window as any).s.comparison),null,"do not replace a missing copy with the other one")
  await page.evaluate(()=>{const {s}=window as any;s.openPage(s.pages[0],2)})
  await page.waitForFunction(()=>(window as any).s.pageVersion===2)
  await visit("other")
  await visit()
  await page.waitForFunction(()=>(window as any).s.pageVersion===2)
  await page.evaluate(()=>(window as any).s.showList())
  await page.waitForFunction(()=>!(window as any).s.selectedPage)
  await visit("other")
  await visit()
  assert.equal(await page.evaluate(()=>(window as any).s.selectedPage),null)
  assert.deepEqual(errors,[])
})

test("a new task keeps its open result when it becomes a conversation, and the next new task starts with none", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react'; import {createRoot} from 'react-dom/client'
      import {useCodevalancheStudioArtifacts} from '@/app/studio/_components/useCodevalancheStudioArtifacts'
      const docs=${JSON.stringify(documents.slice(0,1))}.map(row=>({...row,path:"report.md"}))
      window.fetch=async url=>{
        const q=new URL(url,location.href).searchParams,path=q.get('path'),base={workspaceId:"w1",ok:true,canOpenExternally:false}
        return Response.json(path?{...base,document:{path,kind:"markdown",title:path,size:3,missing:false,modifiedAt:null,content:"abc"}}:{...base,documents:docs})
      }
      const root=createRoot(document.getElementById("root"))
      function App(p){
        const s=window.s=useCodevalancheStudioArtifacts({...p,workspaceId:'w1',workspaceRoot:'/test',tenantId:'tenant',userId:'owner',visible:true,onOpen(){},onShowInFiles(){}})
        return <p>{s.phase}</p>
      }
      window.visit=(conversationId,taskScope)=>root.render(<App conversationId={conversationId} taskScope={taskScope}/>)
      window.visit('draft-new','task-1');window.__ready=true
    `,
  }))
  page.setDefaultTimeout(4500)
  const visit = async (conversation: string, task: string) => {
    await page.evaluate(([c, s]) => (window as any).visit(c, s), [conversation, task])
    await page.waitForFunction(c => (window as any).s.conversationId === c && (window as any).s.phase === "ready", conversation)
  }
  const selected = () => page.evaluate(() => (window as any).s.selected)
  await visit("draft-new", "task-1")
  const path = await page.evaluate(() => { const { s } = window as any; s.open(s.documents[0].path, s.documents[0]); return s.documents[0].path })
  await page.waitForFunction(() => (window as any).s.selected)
  await visit("chat-1", "task-1")
  assert.equal(await selected(), path, "the first message does not close what is being read")
  await visit("draft-new", "task-2")
  assert.equal(await selected(), null, "the next new task is empty")
  await visit("chat-2", "chat-2")
  assert.equal(await selected(), null, "an existing conversation takes nothing from a draft")
  await visit("chat-1", "task-1")
  await page.waitForFunction(() => (window as any).s.selected)
  assert.equal(await selected(), path, "the place went with the conversation")
  assert.deepEqual(errors, [])
})

test("a file opened from a message of a conversation that writes in the project itself is there on return", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react'; import {createRoot} from 'react-dom/client'
      import {setCodevalancheStudioAgentCopyScope} from '@/app/studio/_components/codevalancheStudioAgentCopyScope'
      import {useCodevalancheStudioArtifacts} from '@/app/studio/_components/useCodevalancheStudioArtifacts'
      const docs=${JSON.stringify([documents[0], documents[2]])}.map(row=>({...row,path:"report.md"}))
      window.fetch=async url=>{
        const q=new URL(url,location.href).searchParams,path=q.get('path'),base={workspaceId:"w1",ok:true,canOpenExternally:false}
        return Response.json(path?{...base,document:{path,kind:"markdown",title:path,size:3,missing:false,modifiedAt:null,content:"abc"}}:{...base,documents:window.lost?docs.slice(1):docs})
      }
      const root=createRoot(document.getElementById("root"))
      function App(p){
        const s=window.s=useCodevalancheStudioArtifacts({...p,workspaceId:'w1',workspaceRoot:'/test',tenantId:'tenant',userId:'owner',visible:true,onOpen(){},onShowInFiles(){}})
        return <p>{s.phase}</p>
      }
      window.visit=(conversationId,taskScope)=>{setCodevalancheStudioAgentCopyScope('w1',conversationId);window.key=conversationId;root.render(<App conversationId={conversationId} taskScope={taskScope}/>)}
      window.visit('chat-b','chat-b');window.__ready=true
    `,
  }))
  page.setDefaultTimeout(4500)
  const visit = async (conversation: string, task: string) => {
    await page.evaluate(([c, s]) => (window as any).visit(c, s), [conversation, task])
    await page.waitForFunction(c => (window as any).s.conversationId === c && (window as any).s.phase === "ready", conversation)
  }
  const selected = () => page.evaluate(() => (window as any).s.selected)
  await visit("chat-b", "chat-b")
  // chat-a has its own copy of the file here: the copy comes back, by its own record.
  for (const lost of [false, true]) {
    await page.evaluate(lost => { (window as any).lost = lost }, lost)
    await visit("chat-a", "chat-a")
    await page.evaluate(() => (window as any).s.open("report.md"))
    await page.waitForFunction(() => (window as any).s.selected)
    await visit("chat-b", "chat-b")
    assert.equal(await selected(), null)
    await visit("chat-a", "chat-a")
    await page.waitForFunction(() => (window as any).s.selected, undefined, { timeout: 2000 })
    const origin = await page.evaluate(() => (window as any).s.selectedOrigin)
    assert.deepEqual(origin, lost ? { artifactConversationId: "chat-a" } : { artifactConversationId: "chat-a", artifactFromCopy: "1" })
  }
  await visit("chat-b", "chat-b")
  await page.evaluate(() => { const { s } = window as any; s.open("report.md") })
  await page.waitForFunction(() => (window as any).s.selected)
  await visit("chat-a", "chat-a")
  await visit("chat-b", "chat-b")
  assert.equal(await selected(), null, "another conversation's file is not taken for this one's")
  assert.deepEqual(errors, [])
})

test("a file named in a thread's message, shown at the Coordinator, is read where that thread works", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react'; import {createRoot} from 'react-dom/client'
      import {CodevalancheStudioArtifactsProvider,CodevalancheStudioArtifactsFrom,useStudioArtifacts} from '@/app/studio/_components/CodevalancheStudioArtifactsContext'
      import {setCodevalancheStudioAgentCopyScope} from '@/app/studio/_components/codevalancheStudioAgentCopyScope'
      window.reads=[]
      window.fetch=async url=>{
        const q=new URL(url,location.href).searchParams,path=q.get('path'),base={workspaceId:"w1",ok:true,canOpenExternally:false}
        if(path)window.reads.push(q.get('agentConversationId'))
        return Response.json(path?{...base,document:{path,kind:"markdown",title:path,size:3,missing:false,modifiedAt:null,content:"abc"}}:{...base,documents:[]})
      }
      setCodevalancheStudioAgentCopyScope('w1','main')
      function Link({id}){const a=useStudioArtifacts();return <button id={id} aria-pressed={a.isOpen('report.md')} aria-current={a.activePath==='report.md'} onClick={()=>a.open('report.md')}>{id}</button>}
      createRoot(document.getElementById("root")).render(<CodevalancheStudioArtifactsProvider workspaceId="w1" workspaceRoot="/test" conversationId="main" visible onOpen={()=>{}} onShowInFiles={()=>{}}>
        <Link id="own"/><CodevalancheStudioArtifactsFrom conversationId="chat-a"><Link id="a"/></CodevalancheStudioArtifactsFrom><CodevalancheStudioArtifactsFrom conversationId="chat-b"><Link id="b"/></CodevalancheStudioArtifactsFrom>
      </CodevalancheStudioArtifactsProvider>);window.__ready=true
    `,
  }))
  page.setDefaultTimeout(4500)
  for (const [id, author] of [["a", "chat-a"], ["b", "chat-b"], ["own", "main"]] as const) {
    await page.locator("#" + id).click()
    await page.waitForFunction(author => (window as any).reads.at(-1) === author, author)
    assert.deepEqual(await page.locator("button[aria-current=true]").evaluateAll(all => all.map(el => el.id)), [id], "only the message the open file is from marks it")
  }
  assert.deepEqual(errors, [])
})
