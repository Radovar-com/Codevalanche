import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {
  filterCodevalancheStudioPagesBoard, listCodevalancheStudioPagesBoard, listCodevalancheStudioPagesBoardProjects,
  readCodevalancheStudioPagesBoardRows, resolveCodevalancheStudioPageConversation,
} from "../../app/studio/_components/codevalancheStudioPagesBoardModel.ts"

// Owner, 22 Dec 2026: "Pages" joins the left bar: what agents made, from every project, in one list.

const page = (pageId: string, title: string, createdAt: string, conversationId: string | null = null) =>
  ({ pageId, title, latestVersion: 1, kind: "html", supported: true, createdAt, createdBy: { agent: "codex", conversationId } })
const board = (boardId: string, title: string, frames: [string, string][]) =>
  ({ boardId, title, version: 1, notes: [], frames: frames.map(([pageId, name], index) => ({ pageId, name, version: 1, locked: false, agentChanged: false, x: index * 100, y: 0, width: 90, height: 60 })) })
const answer = (workspaceId: string, pages: unknown[], boards: unknown[] = []) => ({ ok: true, workspaceId, documents: [], pages, boards })
const shop = answer("shop", [page("p1", "Weekly plan", "2026-12-20T10:00:00Z", "chat-1"), page("p2", "Hero A", "2026-12-22T10:00:00Z")], [board("b1", "Landing", [["p2", "Hero A"]])])
const api = answer("api", [page("p3", "Latency report", "2026-12-21T10:00:00Z")])

test("rules: newest first across projects, a board stands for its pages, a wrong answer is not an empty project", () => {
  const projects = [{ id: "shop", name: "Shop" }, { id: "api", name: "API" }]
  const rows = new Map([shop, api].map(value => [value.workspaceId, readCodevalancheStudioPagesBoardRows(value, value.workspaceId)!]))
  const items = listCodevalancheStudioPagesBoard(projects, rows)
  assert.deepEqual(items.map(item => [item.kind, item.title]), [["board", "Landing"], ["page", "Latency report"], ["page", "Weekly plan"]])
  const titles = (projectId: string | null, search: string) => filterCodevalancheStudioPagesBoard(items, { projectId, search }).map(item => item.title)
  assert.deepEqual(titles(null, "hero"), ["Landing"], "a board is found by the name of a page on it")
  assert.deepEqual(titles(null, "API report"), ["Latency report"], "every word counts, the project's name too")
  assert.deepEqual(titles("shop", ""), ["Landing", "Weekly plan"])
  assert.deepEqual(listCodevalancheStudioPagesBoardProjects(items).map(project => [project.id, project.count]), [["shop", 2], ["api", 1]])
  // An older page an agent just gave a new version comes first.
  const updated = { ...shop, pages: shop.pages.map((row: any) => row.pageId === "p1" ? { ...row, updatedAt: "2026-12-23T10:00:00Z" } : row) }
  assert.equal(listCodevalancheStudioPagesBoard(projects, new Map(rows).set("shop", readCodevalancheStudioPagesBoardRows(updated, "shop")!))[0]!.title, "Weekly plan")
  assert.equal(readCodevalancheStudioPagesBoardRows(shop, "api"), null)
  assert.equal(readCodevalancheStudioPagesBoardRows({ ok: true, workspaceId: "api" }, "api"), null)
})

test("rules: a page opens beside its conversation only while that conversation is still listed", () => {
  const known = [{ id: "chat-1" }, { id: "chat-2", archived: true }]
  assert.equal(resolveCodevalancheStudioPageConversation("chat-1", known), "chat-1")
  assert.equal(resolveCodevalancheStudioPageConversation("chat-2", known), null)
  assert.equal(resolveCodevalancheStudioPageConversation("deleted", known), null)
  assert.equal(resolveCodevalancheStudioPageConversation("chat-1", null), null)
})

const stubs = {
  stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
  stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=>'ltr'",
    "app/studio/_components/CodevalancheStudioProjectTabBar": `exports.useCodevalancheStudioProjectStatuses=()=>()=>({waiting:0,errors:0,working:false});`,
    "app/studio/_components/CodevalancheStudioVisualPicker": `exports.ProjectCover=()=>null;`,
    "app/studio/_components/CodevalancheStudioProjectIcon": `exports.CodevalancheStudioProjectIcon=()=>null;`,
    "app/studio/_components/ProviderIcon": `exports.ProviderIcon=()=>null;`,
    "app/studio/_components/CodevalancheStudioPageThumbnail": `const React=require("react");exports.PageThumbnail=props=>React.createElement("i",{"data-thumb":props.workspaceId+"/"+props.pageId});exports.FrameImage=()=>null;`,
    "app/studio/_components/CodevalancheStudioPublishedBoardCard": `exports.BoardThumbnail=()=>null;`,
  },
}

async function openBoard(t: any, answers: Record<string, unknown>) {
  return openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ ...stubs, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {CodevalancheStudioPagesBoard} from '@/app/studio/_components/CodevalancheStudioPagesBoard';
    window.__answers=${JSON.stringify(answers)};window.__urls=[];window.__opened=[];
    window.fetch=async url=>{window.__urls.push(String(url));const value=window.__answers[String(url).split('/workspaces/')[1].split('/')[0]];
      if(!value) return Response.json({ok:false,code:'boom'},{status:500});
      const refusal=value.refusal??(String(url).endsWith("recordedMedia=1")?value.mediaRefusal:null);
      if(refusal) return Response.json({ok:false,code:refusal[1]},{status:refusal[0]});
      if(String(url).endsWith("includePages=only")) return Response.json({...value,documents:[]});
      if(String(url).endsWith("recordedMedia=1")) return Response.json({ok:true,workspaceId:value.workspaceId,documents:value.documents});
      throw Error("Unexpected board request")};
    const slot=document.createElement('div');slot.id='codevalanche-studio-board-slot';document.body.appendChild(slot);
    const projects=[{id:'shop',name:'Shop'},{id:'api',name:'API'}];
    createRoot(document.getElementById('root')).render(<CodevalancheStudioPagesBoard projects={projects} onOpen={item=>window.__opened.push(item.key)}/>);globalThis.__ready=true;
  ` }))
}
const titles = (page: any) => page.getByTestId("board-page").evaluateAll((nodes: Element[]) => nodes.map(node => node.getAttribute("title")))

test("board: every project's pages in one list, filtered by project and by text, and a card opens its page", async t => {
  const { page, errors } = await openBoard(t, { shop, api })
  await page.getByTitle("Weekly plan").waitFor()
  await page.getByTitle("Latency report").waitFor()
  assert.deepEqual(await titles(page), ["Landing", "Latency report", "Weekly plan"])
  await page.waitForFunction(() => (window as any).__urls.length >= 4)
  assert.deepEqual(await page.evaluate(() => (window as any).__urls.map((url: string) => url.split("/workspaces/")[1])), [
    "shop/artifacts?expectedWorkspaceId=shop&includePages=only", "api/artifacts?expectedWorkspaceId=api&includePages=only",
    "shop/artifacts?expectedWorkspaceId=shop&recordedMedia=1", "api/artifacts?expectedWorkspaceId=api&recordedMedia=1",
  ], "only scoped lists, all pages before recorded media")
  await page.getByTestId("board-project").click()
  await page.getByRole("option", { name: /API/ }).click()
  assert.deepEqual(await titles(page), ["Latency report"])
  await page.getByTestId("board-project").click()
  await page.getByRole("option", { name: "All projects" }).click()
  await page.getByRole("searchbox").or(page.getByRole("textbox")).first().fill("weekly")
  assert.deepEqual(await titles(page), ["Weekly plan"])
  await page.getByTestId("board-page").click()
  assert.deepEqual(await page.evaluate(() => (window as any).__opened), ["shop:page:p1"])
  assert.equal(await page.getByTestId("board-pages-incomplete").count(), 0)
  assert.deepEqual(errors, [])
})

test("board: one unreadable project is said and retried, the others stay; no pages at all has its own words", async t => {
  const { page } = await openBoard(t, { shop })
  await page.getByTestId("board-pages-incomplete").waitFor()
  assert.deepEqual(await titles(page), ["Landing", "Weekly plan"])
  await page.evaluate(value => { (window as any).__answers.api = value }, api)
  await page.getByRole("button", { name: "Retry" }).click()
  await page.getByTitle("Latency report").waitFor()
  await page.getByTestId("board-pages-incomplete").waitFor({ state: "detached" })
  const empty = await openBoard(t, { shop: answer("shop", []), api: answer("api", []) })
  await empty.page.getByTestId("board-pages-first").waitFor()
})

test("board: a project says something only when the person can do something about it", async t => {
  const silent: [string, unknown][] = [
    ["folder moved, deleted or on a missing drive", { refusal: [409, "folder_unavailable"] }],
    ["another folder in its place", { refusal: [409, "folder_replaced"] }],
    ["project removed meanwhile", { refusal: [404, "workspace_not_found"] }],
    ["someone else's project", { refusal: [403, "forbidden"] }],
    ["no pages yet", answer("api", [])],
    ["damaged pages", { refusal: [409, "page_data_invalid"] }],
    ["damaged history", { ...answer("api", []), mediaRefusal: [400, "artifact_path_refused"] }],
  ]
  const said: [string, unknown][] = [
    ["folder kept closed", { refusal: [423, "folder_access_denied"] }],
    ["folder could not be opened", { refusal: [500, "folder_open_failed"] }],
  ]
  for (const [name, api] of [...silent, ...said]) await t.test(name, async t => {
    const { page, errors } = await openBoard(t, { shop, api })
    await page.getByTitle("Weekly plan").waitFor()
    await page.waitForFunction(() => (window as any).__urls.some((url: string) => url.endsWith("recordedMedia=1")))
    const note = page.getByTestId("board-pages-incomplete")
    if (said.some(([other]) => other === name)) {
      await note.waitFor()
      const text = (await note.innerText()).replace(/[\u2068\u2069]/g, "")
      assert.match(text, /Couldn't read: API\. If another app is using the folder, close it, then try again\./)
      assert.doesNotMatch(text, /Shop/)
    } else {
      // Both lists are answered at once; two painted frames show whatever they lead to.
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
      assert.equal(await note.count(), 0)
    }
    assert.deepEqual(await titles(page), ["Landing", "Weekly plan"])
    assert.deepEqual(errors.filter(line => !/Failed to load resource/.test(line)), [])
  })
  const none = await openBoard(t, { shop: { refusal: [409, "folder_unavailable"] }, api: { refusal: [409, "folder_unavailable"] } })
  await none.page.getByTestId("board-pages-first").waitFor()
})

test("a chosen page waits for its project and conversation, then opens once in the artifacts pane", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ ...stubs, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {useCodevalancheStudioArtifacts} from '@/app/studio/_components/useCodevalancheStudioArtifacts';
    import {requestCodevalancheStudioPageOpen} from '@/app/studio/_components/codevalancheStudioPageOpenRequest';
    window.__request=requestCodevalancheStudioPageOpen;window.__opens=0;
    window.fetch=async()=>new Response('{}',{status:500});
    function App(){const [at,go]=React.useState(['api','chat-9']);window.__go=(...next)=>go(next);
      const state=useCodevalancheStudioArtifacts({workspaceId:at[0],workspaceRoot:'/'+at[0],conversationId:at[1],visible:false,onOpen:()=>{window.__opens++},onShowInFiles(){}});
      return <output>{JSON.stringify([at[0],state.selectedPage?.pageId??null,state.boardId])}</output>}
    createRoot(document.getElementById('root')).render(<App/>);globalThis.__ready=true;
  ` }))
  const shows = (value: unknown[], opens: number) => page.waitForFunction(([text, count]: [string, number]) =>
    document.querySelector("output")?.textContent === text && (window as any).__opens === count, [JSON.stringify(value), opens])
  await page.evaluate(() => (window as any).__request({ workspaceId: "shop", conversationId: "chat-1", target: { pageId: "p1" } }))
  await shows(["api", null, null], 0)
  await page.evaluate(() => (window as any).__go("shop", "chat-0"))
  await shows(["shop", null, null], 0)
  await page.evaluate(() => (window as any).__go("shop", "chat-1"))
  await shows(["shop", "p1", null], 1)
  // Already on screen: opens at once, whichever conversation is shown.
  await page.evaluate(() => (window as any).__request({ workspaceId: "shop", conversationId: null, target: { boardId: "b1" } }))
  await shows(["shop", null, "b1"], 2)
  // Taken once: coming back later opens nothing.
  await page.evaluate(() => (window as any).__go("api", "chat-9"))
  await shows(["api", null, null], 2)
  await page.evaluate(() => (window as any).__go("shop", "chat-1"))
  await shows(["shop", null, null], 2)
  assert.deepEqual(errors, [])
})

test("left bar: Pages sits after Tasks and opens its screen", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ ...stubs, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {CodevalancheStudioNavigationRail} from '@/app/studio/_components/CodevalancheStudioNavigationRail';
    import {useCodevalancheStudioHomeBoards} from '@/app/studio/_components/codevalancheStudioHomeBoardsStore';
    function App(){return <CodevalancheStudioNavigationRail board={useCodevalancheStudioHomeBoards().board} projects={[]} favorites={[]} selectedProjectId={null} onOpenProject={()=>{}} footer={null}/>}
    createRoot(document.getElementById('root')).render(<App/>);globalThis.__ready=true;
  ` }))
  const buttons = page.getByTestId("studio-navigation-rail").getByRole("button")
  assert.deepEqual(await buttons.evaluateAll((nodes: Element[]) => nodes.map(node => node.getAttribute("title"))), ["Projects", "Tasks", "Pages", "Arcade", "Automations"])
  await page.getByTestId("sidebar-board-pages").click()
  assert.equal(await page.getByTestId("sidebar-board-pages").getAttribute("aria-current"), "page")
  assert.deepEqual(errors, [])
})

// 23 Dec 2026: one board whose file was cut short made the whole list fail.
const damaged = [{ boardId: "bad-1", title: "Checkout", damaged: true }, { boardId: "bad-2", title: null, damaged: true }]

test("board: a damaged board is shown as damaged beside the good ones and cannot be opened", async t => {
  const { page, errors } = await openBoard(t, { shop: { ...shop, boards: [...shop.boards, ...damaged] }, api })
  await page.getByTitle("Landing").waitFor()
  assert.deepEqual((await titles(page)).sort(), ["Board", "Checkout", "Landing", "Latency report", "Weekly plan"])
  const row = page.getByTestId("board-page").filter({ hasText: "Checkout" })
  assert.match(await row.innerText(), /This board can’t be read\. Its file was not changed\./)
  assert.equal(await row.isDisabled(), true)
  await page.getByTitle("Landing").click()
  assert.deepEqual(await page.evaluate(() => (window as any).__opened), ["shop:board:b1"])
  assert.deepEqual(errors, [])
})

/** The results of one conversation; `__onlyDamaged` opens it anew on the second answer. */
const resultsPane = (first: object, onlyDamaged: object) => buildCodevalancheChromiumBundle({
  stubsBySpec: { "next/navigation": "exports.useRouter=()=>({push(){}})", "next/dynamic": "exports.__esModule=true;exports.default=()=>()=>null" },
  stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {CodevalancheStudioArtifactsPane as Pane} from '@/app/studio/_components/CodevalancheStudioArtifactsPane';
    import {CodevalancheStudioArtifactsProvider as Provider} from '@/app/studio/_components/CodevalancheStudioArtifactsContext';
    window.__answer=${JSON.stringify(first)};
    window.fetch=async()=>Response.json({ok:true,workspaceId:'shop',documents:[],pages:[],boards:[],canOpenExternally:true,...window.__answer});
    const noop=()=>{};
    const view=key=><Provider key={key} workspaceId="shop" workspaceRoot="/shop" conversationId="chat-1" visible paneOpen onOpen={noop} onShowInFiles={noop}><Pane controls={null}/></Provider>;
    const root=createRoot(document.getElementById('root'));root.render(view('all'));
    window.__onlyDamaged=()=>{window.__answer=${JSON.stringify(onlyDamaged)};root.render(view('damaged'))};window.__ready=true;`,
})

test("results pane: a damaged board is a line that says so, beside the good ones", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await resultsPane({ boards: [...shop.boards, ...damaged] }, { boards: damaged }), { viewport: { width: 700, height: 700 } })
  await page.getByRole("button", { name: /Landing/ }).waitFor()
  const lines = page.getByTestId("artifacts-damaged-board")
  assert.deepEqual(await lines.allTextContents(), ["Checkout", "Board"].map(title => `${title}This board can’t be read. Its file was not changed.`))
  assert.equal(await lines.getByRole("button").count(), 0)
  await page.evaluate(() => (window as any).__onlyDamaged())
  await page.getByRole("button", { name: /Landing/ }).waitFor({ state: "detached" })
  await lines.first().waitFor()
  assert.equal(await page.getByText("No documents yet").count(), 0, "a damaged board is not an empty list")
  assert.deepEqual(errors, [])
})

test("a page whose saved file changed can be deleted, and the version before it opened", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ stubsBySpec: stubs.stubsBySpec, stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "app/studio/_components/CodevalancheStudioLiveArtifact": `exports.CodevalancheStudioLiveArtifact=()=>null;`,
    "app/studio/_components/CodevalancheStudioPageComments": `exports.CodevalancheStudioPageComments=()=>null;`,
    "app/studio/_components/CodevalancheStudioPageFrame": `exports.CodevalancheStudioPageFrame=()=>null;`,
    "app/studio/_components/CodevalancheStudioPageToolbar": `exports.CodevalancheStudioPageToolbar=()=>null;`,
    "app/studio/_components/CodevalancheStudioArtifactsContext": `exports.useStudioArtifacts=()=>({pages:[],pageVersion:null,setPageVersion:version=>window.__calls.push(["version",version]),removePage:id=>window.__calls.push(["removed",id])});`,
  }, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {CodevalancheStudioPublishedPage} from '@/app/studio/_components/CodevalancheStudioPublishedPage';
    window.__calls=[];
    window.fetch=async(url,init)=>{if(init?.method==="POST"){window.__calls.push([JSON.parse(init.body).action,JSON.parse(init.body).pageId]);return Response.json({ok:true,workspaceId:"shop",pageId:"p1"})}
      return Response.json({ok:false,code:"page_data_invalid"},{status:409})};
    createRoot(document.getElementById('root')).render(<CodevalancheStudioPublishedPage workspaceId="shop" page={{pageId:"p1",title:"Weekly plan",latestVersion:3}}/>);globalThis.__ready=true;
  ` }))
  await page.getByTestId("page-unverified-before").click()
  await page.getByTestId("page-unverified-delete").click()
  await page.getByRole("dialog").or(page.getByRole("alertdialog")).getByRole("button", { name: "Delete" }).click()
  await page.waitForFunction(() => (window as any).__calls.length === 3)
  assert.deepEqual(await page.evaluate(() => (window as any).__calls), [["version", 2], ["deletePage", "p1"], ["removed", "p1"]])
  assert.deepEqual(errors, [])
})

// 23 Dec 2026: one page whose file was cut short made the whole list of pages and boards fail.
const damagedPages = [{ pageId: "bad-1", title: "Pricing", damaged: true }, { pageId: "bad-2", title: null, damaged: true }]

test("board: a damaged page is shown as damaged beside the good ones and cannot be opened", async t => {
  const { page, errors } = await openBoard(t, { shop: { ...shop, pages: [...shop.pages, ...damagedPages] }, api })
  await page.getByTitle("Landing").waitFor()
  assert.deepEqual((await titles(page)).sort(), ["Landing", "Latency report", "Page", "Pricing", "Weekly plan"])
  const row = page.getByTestId("board-page").filter({ hasText: "Pricing" })
  assert.match(await row.innerText(), /This page can’t be read\. Its file was not changed\./)
  assert.equal(await row.isDisabled(), true)
  await page.getByTitle("Weekly plan").click()
  assert.deepEqual(await page.evaluate(() => (window as any).__opened), ["shop:page:p1"])
  assert.deepEqual(errors, [])
})

test("results pane: a damaged page is a line that says so, beside the good ones", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await resultsPane({ pages: [...shop.pages, ...damagedPages] }, { pages: damagedPages }), { viewport: { width: 700, height: 700 } })
  await page.getByRole("button", { name: "Weekly plan" }).waitFor()
  const lines = page.getByTestId("artifacts-damaged-page")
  assert.deepEqual(await lines.allTextContents(), ["Pricing", "Page"].map(title => `${title}This page can’t be read. Its file was not changed.`))
  assert.equal(await lines.getByRole("button").count(), 0)
  await page.getByTestId("artifacts-search").fill("pric")
  await page.getByRole("button", { name: "Weekly plan" }).waitFor({ state: "detached" })
  assert.equal(await lines.count(), 1, "a damaged page is found by its name")
  await page.getByTestId("artifacts-search").fill("")
  await page.getByRole("button", { name: "Weekly plan" }).waitFor()
  await page.evaluate(() => (window as any).__onlyDamaged())
  await page.getByRole("button", { name: "Weekly plan" }).waitFor({ state: "detached" })
  await lines.nth(1).waitFor()
  assert.equal(await page.getByText("No documents yet").count(), 0, "a damaged page is not an empty list")
  assert.deepEqual(errors, [])
})

test("Pages opens a recorded file once with the exact source copy, and rejects an invalid path", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ ...stubs, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {useCodevalancheStudioArtifacts} from '@/app/studio/_components/useCodevalancheStudioArtifacts';
    import {requestCodevalancheStudioPageOpen} from '@/app/studio/_components/codevalancheStudioPageOpenRequest';
    window.__opens=0;window.__lists=[];
    window.fetch=async(url,init)=>{
      const request=new URL(String(url),location.href)
      window.__lists.push([(init?.method??"GET"),request.pathname,request.search])
      if(request.pathname!=="/api/codevalanche/workspaces/shop/artifacts" ||
         request.search!=="?expectedWorkspaceId=shop&conversationId=abc&includePages=1") throw Error("Unexpected request")
      return Response.json({ok:true,workspaceId:"shop",canOpenExternally:true,pages:[],boards:[],documents:[
        {path:"maps/trail.pdf",conversationId:"abc",fromAgentCopy:true,missing:false,size:32,modifiedAt:null,createdAt:"",agent:"codex"}
      ]})
    }
    window.__request = path=>requestCodevalancheStudioPageOpen({workspaceId:'shop',conversationId:'abc',
      target:{file:{path,conversationId:'abc',fromAgentCopy:true}}})
    function App(){
      const state=useCodevalancheStudioArtifacts({workspaceId:'shop',workspaceRoot:'/shop',conversationId:'abc',visible:false,onOpen:()=>{window.__opens++},onShowInFiles(){}})
      return <output>{JSON.stringify([state.selected,state.selectedOrigin])}</output>
    }
    createRoot(document.getElementById('root')).render(<App/>);globalThis.__ready=true;
  ` }))
  const request = (path: string) => page.evaluate(file => (window as unknown as {__request:(s:string)=>void}).__request(file),path)
  await request("../other/report.pdf")
  await request("maps/trail.pdf")
  await page.waitForFunction(()=>Reflect.get(window,"__opens")>0)
  assert.deepEqual(JSON.parse(await page.locator("output").innerText()),["maps/trail.pdf",{artifactConversationId:"abc",artifactFromCopy:"1"}])
  assert.equal(await page.evaluate(()=>Reflect.get(window,"__opens")),1)
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"__lists")),[
    ["GET","/api/codevalanche/workspaces/shop/artifacts","?expectedWorkspaceId=shop&conversationId=abc&includePages=1"],
  ])
  assert.deepEqual(errors,[])
})

test("Pages combines name and type across chats, ignores unrecorded kinds and keeps same-name copies separate", () => {
  const projects = [{ id: "shop", name: "Shop" }, { id: "api", name: "API" }]
  const document = {path:"maps/Trail.PNG",conversationId:"chat-1",agent:"codex",createdAt:"2026-12-23T12:31:00Z",size:21,missing:false,modifiedAt:null}
  const a = readCodevalancheStudioPagesBoardRows({...shop,documents:[document,
    {...document,fromAgentCopy:true,conversationId:"other"},
    {...document,path:"notes.docx"}, {...document,path:"../other.png"},
    {...document,path:"maps/gone.pdf",missing:true}, {...document,path:"doc.pdf",fromAgentCopy:true,conversationId:""},
  ]},"shop")!
  const b = readCodevalancheStudioPagesBoardRows({...api,documents:[{...document,path:"Trail.pdf",conversationId:"chat-2"}]},"api")!
  const all = listCodevalancheStudioPagesBoard(projects,new Map([["shop",a],["api",b]]))
  const search = (kind:"page"|"image"|"pdf"|"all",query = "") =>
    filterCodevalancheStudioPagesBoard(all,{projectId:null,search:query,kind})
  assert.deepEqual(search("pdf").map(item=>item.title),["Trail.pdf"])
  assert.equal(search("image","traIL").length,2)
  assert.equal(search("page","trail").length,0)
  assert.equal(search("page","hero")[0]?.kind,"board")
  assert.equal(search("all","trail").length,3)
  assert.equal(new Set(all.map(item=>item.key)).size,6)
})
