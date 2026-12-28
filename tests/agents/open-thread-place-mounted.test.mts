import assert from "node:assert/strict"
import { settled } from "../_helpers/codevalancheSettledPage.mts"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { parseCodevalancheStudioTeamPlaces, serializeCodevalancheStudioTeamPlaces } from "../../app/studio/_components/codevalancheStudioTeamPlacesRecord.ts"

// F01: the thread open in a project's panel comes back with the project, and leaves only when the project's own list says so.
const KEY = "codevalanche-studio:project-panel:v1"
const entry = `
  import React from 'react';import{createRoot}from'react-dom/client';
  import{useCodevalancheStudioProjectWorker as useWorker}from'@/app/studio/_components/useCodevalancheStudioProjectWorker';
  import{requestCodevalancheProjectWorkerOpen as openWorker}from'@/app/studio/_components/codevalancheStudioProjectWorkerOpenRequest';
  window.__lists=[];window.__opens=0;window.__answer=null;
  window.fetch=async url=>{if(!String(url).includes('/conversations'))return Response.json({ok:true,settings:{}});window.__lists.push(String(url));if(!window.__answer)throw new TypeError('Failed to fetch');return Response.json({ok:true,conversations:window.__answer})};
  const noop=()=>{};
  window.__open=w=>openWorker({tenantId:'t',userId:'u',workspaceId:w,coordinatorConversationId:'coord-'+w,conversationId:'chat-a',title:'Import'});
  window.__elsewhere=()=>window.dispatchEvent(new CustomEvent('codevalanche-conversations-changed',{detail:{remoteWorkspaceId:'w1'}}));
  function App(){const[w,setW]=React.useState('w1'),[open,setOpen]=React.useState(true);window.__move=setW;window.__pane=setOpen;
    const panes=React.useMemo(()=>({open(){window.__opens++;setOpen(true)},close:async()=>{setOpen(false)},restore:noop,setActiveTab:noop,openKinds:open?['worker']:[]}),[open]);
    const worker=useWorker({tenantId:'t',userId:'u',workspaceId:w,coordinatorConversationId:'coord-'+w,conversationId:'coord-'+w,panes});window.__back=worker.back;
    return <p data-testid="shown">{w}:{worker.target?worker.target.title:worker.gone?'gone '+worker.gone:'list'}:{open?'pane':'no pane'}</p>}
  createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`

async function mount(t: TestContext) {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB }, entry }))
  page.setDefaultTimeout(10_000)
  const run = (name: string, value?: unknown) => page.evaluate(([name, value]) => { (window as any)[name as string](value) }, [name, value] as const)
  const answer = (rows: unknown) => page.evaluate(rows => { (window as any).__answer = rows }, (rows as object[]).map(row => ({ title: "Import", updatedAt: "2026-12-23T10:00:00.000Z", ...row })))
  const read = <T,>(name: string) => page.evaluate(name => (window as any)[name], name) as Promise<T>
  const shows = (text: string) => page.getByText(text, { exact: true }).waitFor()
  const listsRead = (count: number) => page.waitForFunction(count => (window as any).__lists.length >= count, count)
  await shows("w1:list:pane")
  await run("__open", "w1")
  await shows("w1:Import:pane")
  return { page, errors, run, answer, read, shows, listsRead }
}

test("a change in another window: the project's list decides, and a list that cannot be read decides nothing", async t => {
  const { page, run, answer, shows, listsRead } = await mount(t)
  await run("__elsewhere"); await listsRead(1)
  await settled(page)
  await shows("w1:Import:pane")
  await answer([{ id: "chat-a" }, { id: "chat-b" }])
  await run("__elsewhere"); await listsRead(2)
  await settled(page)
  await shows("w1:Import:pane")
  // One row could not be read: the list cannot say that this thread is gone.
  await answer([{ id: "chat-a", updatedAt: 7 }, { id: "chat-b" }])
  await run("__elsewhere"); await listsRead(3)
  await settled(page)
  await shows("w1:Import:pane")
  await answer([{ id: "chat-b" }])
  await run("__elsewhere")
  await shows("w1:gone Import:pane")
})

test("a thread archived in another window leaves the panel too", async t => {
  const { run, answer, shows } = await mount(t)
  // Another row that cannot be read does not hide what this one says.
  await answer([{ id: "chat-a", archived: true }, { id: "chat-b", updatedAt: 7 }])
  await run("__elsewhere")
  await shows("w1:gone Import:pane")
})

test("the thread comes back with its project, without opening a pane that was closed; Back forgets it", async t => {
  const { page, run, answer, read, shows, errors } = await mount(t)
  await answer([{ id: "chat-a" }])
  assert.equal(await read<number>("__opens"), 1, "a click opens the pane")
  await run("__move", "w2"); await shows("w2:list:pane")
  await run("__pane", false)
  await run("__move", "w1"); await shows("w1:Import:no pane")
  assert.equal(await read<number>("__opens"), 1, "coming back opens nothing by itself")
  assert.match(await page.evaluate(key => localStorage.getItem(key) ?? "", KEY), /"thread":\{"conversationId":"chat-a","title":"Import"\}/u, "and it is written down for the next start")
  await run("__back"); await shows("w1:list:no pane")
  await run("__move", "w2"); await shows("w2:list:no pane")
  await run("__move", "w1"); await shows("w1:list:no pane")
  assert.doesNotMatch(await page.evaluate(key => localStorage.getItem(key) ?? "", KEY), /"thread"/u)
  assert.deepEqual(errors, [])
})

test("a thread that went away meanwhile comes back as the list and its notice", async t => {
  const { run, answer, shows } = await mount(t)
  await run("__move", "w2"); await shows("w2:list:pane")
  await answer([])
  await run("__move", "w1")
  await shows("w1:gone Import:pane")
})

test("the record keeps the open thread, reads what earlier versions wrote and drops what it cannot read", () => {
  const old = [["w1", { destination: "results", scope: "project", state: "all", model: null, top: 4, row: "a" }]]
  assert.equal(serializeCodevalancheStudioTeamPlaces(parseCodevalancheStudioTeamPlaces(JSON.stringify(old))), JSON.stringify(old), "an old record is read and written as it was")
  const thread = { conversationId: "chat-a", title: "Import" }
  const withThread = (value: unknown) => parseCodevalancheStudioTeamPlaces(JSON.stringify([["w1", { ...old[0]![1] as object, thread: value }]])).get("w1")
  assert.deepEqual(withThread({ ...thread, more: 1 })?.thread, thread)
  for (const broken of [null, "chat-a", 7, {}, { conversationId: "", title: "x" }, { conversationId: "chat-a" }, { conversationId: 3, title: "x" }]) {
    const place = withThread(broken)
    assert.equal(place?.thread, undefined, JSON.stringify(broken))
    assert.equal(place?.destination, "results", "the rest of the place stays")
  }
})
