import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// F07/P03: a link to a message outside what the conversation has read asks for the history once, then looks again.
const entry = `
  import React from 'react';import{createRoot}from'react-dom/client';
  import{followCodevalancheStudioRequestAnchor as follow}from'@/app/studio/_components/codevalancheStudioRequestAnchor';
  import{useCodevalancheStudioMessageReader as useReader}from'@/app/studio/_components/codevalancheStudioMessageReach';
  import{subscribeCodevalancheTranscriptRevealRequests as onReveal}from'@/app/studio/_components/transcript/revealRequest';
  import{CodevalancheStudioClosedRequestNotice as Notice}from'@/app/studio/_components/CodevalancheStudioClosedRequestNotice';
  window.__asked=0;window.__revealed=[];onReveal(request=>window.__revealed.push(request.conversationKey+'/'+request.messageId));
  function App(){const[state,setState]=React.useState({rows:['recent-9'],older:3,loading:false,incomplete:false});
    window.__answer=change=>setState(current=>({...current,loading:false,...change}));
    useReader({messageOfRun:(run,owner)=>state.folded?.[owner?"user:"+run:run]??null,workspaceId:'w1',conversationId:'chat-a',olderRemaining:state.older,loading:state.loading,incomplete:state.incomplete,requestWhole(){window.__asked++;setState(current=>({...current,loading:true}))}});
    return <main data-codevalanche-chat-workspace="w1" data-codevalanche-chat-conversation="chat-a"><Notice conversationId={state.at??"chat-a"}/>{state.rows.map(id=><div key={id} data-message-id={id} data-chat-speaker={id.startsWith("by-")?"user":"assistant"} data-owner-run-id={id.startsWith("by-")?id.slice(3):undefined} data-message-run-id={id.startsWith('of-')?id.slice(3):undefined}>{id}</div>)}</main>}
  window.__done=false;window.__follow=(timeoutMs,ref='message:old-1')=>{window.__done=false;follow({workspaceId:'w1',conversationId:'chat-a',requestEventRef:ref,timeoutMs,onDone:()=>{window.__done=true}})};
  createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`

async function mount(t: TestContext, ref = 'message:old-1', overview: object | null = null) {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "app/studio/_components/CodevalancheStudioAgentWindowCoordinator": `exports.useCodevalancheStudioAgentWindowCoordinator=()=>({workspaceId:"w1",conversationId:"coord",overview:window.__overview??null})` }, entry }))
  page.setDefaultTimeout(10_000)
  await page.getByText("recent-9").waitFor()
  await page.clock.install()
  await page.evaluate(([ref, overview]) => { Object.assign(window, { __overview: overview }); (window as any).__follow(400, ref) }, [ref, overview] as const)
  if (overview) { await page.clock.runFor(500); await page.getByTestId("closed-request").waitFor() }
  await page.waitForFunction(() => (window as any).__asked === 1)
  return { page, errors, answer: (change: object) => page.evaluate(change => (window as any).__answer(change), change), asked: () => page.evaluate(() => (window as any).__asked) }
}
const notice = '[data-testid="missing-message"]'

test("the history is read once, however long it takes, and the message is shown", async t => {
  const { page, answer, asked, errors } = await mount(t)
  await page.clock.runFor(1_200)
  assert.equal(await page.locator(notice).count(), 0, "nothing is said missing while it is still being read")
  assert.equal(await page.evaluate(() => (window as any).__done), false)
  // A saved message is drawn under its entry's name.
  await answer({ rows: ["message:old-1", "recent-9"], older: 0 })
  await page.waitForFunction(() => (window as any).__done)
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.messageId), "message:old-1")
  assert.equal(await asked(), 1)
  const revealed = await page.evaluate(() => (window as any).__revealed)
  assert.ok(revealed.includes("chat-a/old-1") && revealed.includes("chat-a/message:old-1"), "a folded turn is asked to open")
  assert.equal(await page.locator(notice).count(), 0)
  assert.deepEqual(errors, [])
})

test("a message the whole history does not have is said, and the notice leaves if the message comes after all", async t => {
  const { page, answer, asked } = await mount(t)
  await answer({ rows: ["older-2", "recent-9"], older: 0 })
  await page.locator(notice).waitFor()
  assert.match(await page.locator(notice).innerText(), /That message could not be found here/u)
  assert.equal(await asked(), 1)
  await answer({ rows: ["old-1", "older-2", "recent-9"] })
  await page.locator(notice).waitFor({ state: "detached" })
})

test("history that could not be read is not asked for again and again", async t => {
  const { page, answer, asked } = await mount(t)
  await answer({ incomplete: true })
  await page.locator(notice).waitFor()
  await page.clock.runFor(600)
  assert.equal(await asked(), 1)
})

const asked = { tasks: [], ownerDecisions: { open: 0, items: [{ decisionId: "q1", requestRef: "q1", state: "resolved", endedAtMs: 5, outcome: { action: "answered", atMs: 5 }, author: { kind: "worker", title: "A" },
  destination: { conversationId: "chat-a", runId: "r1", agentId: "a1" } }] } }

test("an old question answered long ago: the thread goes to what its attempt wrote, and still says how it closed", async t => {
  const { page, answer, asked: reads, errors } = await mount(t, "run-decision:question:q1", asked)
  await answer({ rows: ["of-r0", "recent-9"], older: 0, folded: { r1: "of-r1" } })
  await page.waitForFunction(() => (window as any).__revealed.includes("chat-a/of-r1"))
  await answer({ rows: ["of-r0", "of-r1", "recent-9"], older: 0 })
  await page.waitForFunction(() => (document.activeElement as HTMLElement).dataset.messageId === "of-r1")
  assert.equal(await reads(), 1)
  assert.match(await page.getByTestId("closed-request").innerText(), /closed in the meantime/u)
  assert.deepEqual(errors, [])
})

test("someone who moves on while the old history is read is not pulled back", async t => {
  const { page, answer } = await mount(t, "run-decision:question:q1", asked)
  await page.evaluate(() => { document.addEventListener("wheel", () => { (window as any).__wheeled = true }, { once: true }) })
  await page.mouse.move(20, 20)
  await page.mouse.wheel(0, 10)
  await page.waitForFunction(() => (window as any).__wheeled)
  await answer({ rows: ["of-r1", "recent-9"], older: 0 })
  await page.getByText("of-r1").waitFor()
  await page.clock.runFor(1_000)
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true)
  await page.getByTestId("closed-request").waitFor()
})

test("the old place is shown once: coming back to the conversation later does not go there again", async t => {
  const { page, answer } = await mount(t, "run-decision:question:q1", asked)
  await answer({ rows: ["of-r1", "recent-9"], older: 0 })
  await page.waitForFunction(() => (document.activeElement as HTMLElement).dataset.messageId === "of-r1")
  await page.evaluate(() => (document.activeElement as HTMLElement).blur())
  await answer({ at: "chat-b" })
  await page.getByTestId("closed-request").waitFor({ state: "detached" })
  await answer({ at: "chat-a" })
  await page.getByTestId("closed-request").waitFor()
  await page.clock.runFor(1_000)
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true)
})

test("someone who scrolled before the link said that its question closed stays where they are", async t => {
  const { page, answer, asked: reads } = await mount(t)
  await page.evaluate(overview => { Object.assign(window, { __overview: overview }) }, asked)
  await answer({ rows: ["of-r1", "recent-9"], older: 0 })
  await page.evaluate(() => { document.addEventListener("wheel", () => { (window as any).__wheeled = true }, { once: true }); (window as any).__follow(400, "run-decision:question:q1") })
  await page.mouse.move(20, 20)
  await page.mouse.wheel(0, 10)
  await page.waitForFunction(() => (window as any).__wheeled)
  await page.clock.runFor(1_000)
  await page.getByTestId("closed-request").waitFor()
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true)
  assert.equal(await reads(), 1)
})

test("a request reaches the owner's folded historical row, never the answer or the next user", async t => {
  const { page, answer, asked, errors } = await mount(t, "owner-run:r1")
  await answer({ rows: ["of-r1", "by-r2", "of-r2"], older: 0, folded: { "user:r1": "by-r1", r1: "of-r1" } })
  await page.waitForFunction(() => (window as any).__revealed.includes("chat-a/by-r1"))
  assert.equal(await page.evaluate(() => (window as any).__done), false)
  await answer({ rows: ["by-r1", "of-r1", "by-r2", "of-r2"] })
  await page.waitForFunction(() => (document.activeElement as HTMLElement).dataset.messageId === "by-r1")
  assert.equal(await asked(), 1)
  assert.deepEqual(errors, [])
})

test("missing owner words never fall back to the assistant", async t => {
  const { page, answer } = await mount(t, "owner-run:r1")
  await answer({ rows: ["of-r1", "by-r2"], older: 0 })
  await page.clock.runFor(700)
  await page.locator(notice).waitFor()
  assert.equal(await page.locator('[data-message-id="of-r1"]:focus').count(), 0)
})
