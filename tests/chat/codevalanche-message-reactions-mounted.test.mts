// The smiley among an answer's actions and the emoji under messages, in the real
// chat message, in real Chromium. `window.fetch` stands in for the engine and
// keeps the reactions, so a remount is a reopened conversation.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

const bundle = () => buildCodevalancheChromiumBundle({
  stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection=()=>"ltr";',
    "components/ui/toast": "exports.showToast=toast=>window.__toasts.push(toast);",
  },
  entry: `
  window.__toasts=[];window.__calls=[];window.__stored=[{target:'prompt:run-1',emoji:'heart',by:'agent',at:'x'}];window.__fail=false;
  window.fetch=async(url,init)=>{const method=(init&&init.method)||'GET';
    if(!String(url).endsWith('/conversations/c1/reactions'))return new Response('{}',{status:404,headers:{'content-type':'application/json'}});
    const body=init&&init.body?JSON.parse(init.body):null;window.__calls.push({method,body});
    if(body&&window.__fail)return new Response('{"ok":false}',{status:500,headers:{'content-type':'application/json'}});
    if(body&&window.__lose)throw new TypeError('Failed to fetch');
    if(body){window.__stored=window.__stored.filter(r=>r.by!=='user'||r.target!==body.target||r.emoji!==body.emoji);
      if(body.on)window.__stored.push({target:body.target,emoji:body.emoji,by:'user',at:'x'})}
    return new Response(JSON.stringify({ok:true,reactions:window.__stored}),{status:200,headers:{'content-type':'application/json'}})};
  import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
  import {ChatMessage} from '@/app/studio/_components/CodevalancheStudioChatTimeline';
  import {CodevalancheStudioMessageReactionsProvider} from '@/app/studio/_components/CodevalancheStudioMessageReactions';
  const no=()=>{};const base={createdAt:"2026-12-27T15:33:00.000Z",title:'',workspaceId:'w1',conversationId:'c1',copied:false,onCopy:no,onBranch:no,changedPaths:[],changedFiles:[],changedFileDiffs:[],
    changedFilesCollapsed:true,onToggleChangedFiles:no,onUndoChangedFiles:no,onReviewFileDecision:no,onReviewHunkDecision:no,onApplyHunkChoices:no,onReviewHunkComment:no,
    onReviewHunkCommentEdit:no,onReviewHunkCommentDelete:no,aiReviewDecisions:{},aiReviewComments:{}};
  function App(){const[run,setRun]=useState(null);const[visit,setVisit]=useState(0);window.__setRun=setRun;window.__reopen=()=>setVisit(v=>v+1);
    return <div style={{width:720,padding:24}}><CodevalancheStudioMessageReactionsProvider key={visit} workspaceId="w1" conversationId="c1" liveRunId={run}>
      <div data-testid="user-row"><ChatMessage {...base} id="u1" role="user" body="Thank you, it works!" reactionTarget="prompt:run-1"/></div>
      <div data-testid="answer-row"><ChatMessage {...base} id="a1" role="assistant" body="Done: the button is green." reactionTarget="answer:run-1"/></div>
      <div data-testid="live-row"><ChatMessage {...base} id="a2" role="assistant" body="Working on it" isStreaming reactionTarget="answer:run-2"/></div>
      <div data-testid="emoji-row"><ChatMessage {...base} id="a3" role="assistant" body={"abcd ".repeat(80).slice(0,399)+"\u{1F600} after the cut"} reactionTarget="answer:run-3"/></div>
    </CodevalancheStudioMessageReactionsProvider></div>}
  createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`,
})

test("the person reacts to an answer, sees it at once, finds it again and takes it back; the agent's stays its own", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await bundle(), { initialCss: await motionRegressionCss(), language: "en", theme: "light" })
  const user = page.getByTestId("user-row"), answer = page.getByTestId("answer-row")
  const calls = (method: string) => page.evaluate(m => (window as any).__calls.filter((call: any) => call.method === m), method)

  // The agent's emoji is under the person's message; it is no button, and the person has none for their own words.
  await user.getByRole("img", { name: "From the agent: Love" }).waitFor()
  assert.equal(await user.getByRole("button", { name: "React", exact: true }).count(), 0)
  assert.equal(await page.getByTestId("live-row").getByRole("button", { name: "React", exact: true }).count(), 0, "not while the answer is being written")

  await answer.hover()
  await answer.getByRole("button", { name: "React", exact: true }).click()
  const picker = page.getByTestId("studio-chat-reaction-picker")
  await picker.waitFor()
  assert.equal(await picker.getByRole("button").count(), 8)
  await picker.getByRole("button", { name: "Celebrate", exact: true }).click()
  const mine = answer.getByRole("button", { name: "From you: Celebrate" })
  await mine.waitFor()
  await picker.waitFor({ state: "detached" })
  assert.deepEqual((await calls("PATCH")).map((call: any) => call.body), [{ target: "answer:run-1", emoji: "celebrate", on: true, excerpt: "Done: the button is green." }])

  await page.evaluate(() => (window as any).__reopen())
  await mine.waitFor()

  await mine.click()
  await mine.waitFor({ state: "detached" })
  await page.waitForFunction(() => (window as any).__stored.length === 1)
  assert.equal(await user.getByRole("img", { name: "From the agent: Love" }).count(), 1)

  // Reads happen when the conversation opens and when a run starts or ends, never on a timer.
  const before = (await calls("GET")).length
  await page.evaluate(() => { (window as any).__stored.push({ target: "answer:run-1", emoji: "eyes", by: "agent", at: "x" }); (window as any).__setRun("run-2") })
  await answer.getByRole("img", { name: "From the agent: Looking" }).waitFor()
  assert.equal((await calls("GET")).length, before + 1)
  // A stub answer for the page's other reads is not this test's subject.
  assert.deepEqual(errors.filter(error => !/404/u.test(error)), [])
})

test("a reaction that could not be saved goes away and says so", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await bundle(), { initialCss: await motionRegressionCss(), language: "en", theme: "dark" })
  const answer = page.getByTestId("answer-row")
  await page.getByTestId("user-row").getByRole("img").waitFor()
  await page.evaluate(() => { (window as any).__fail = true })
  await answer.hover()
  await answer.getByRole("button", { name: "React", exact: true }).click()
  await page.getByTestId("studio-chat-reaction-picker").getByRole("button", { name: "Like", exact: true }).click()
  await page.waitForFunction(() => (window as any).__toasts.length === 1)
  assert.equal(await answer.getByRole("button", { name: "From you: Like" }).count(), 0)
  assert.deepEqual(await page.evaluate(() => (window as any).__toasts), [{ kind: "error", message: "The reaction was not saved. Try again." }])
})

test("a reaction whose save was lost on the way goes away and says so once", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await bundle(), { initialCss: await motionRegressionCss(), language: "en", theme: "dark" })
  const answer = page.getByTestId("answer-row")
  await page.getByTestId("user-row").getByRole("img").waitFor()
  await page.evaluate(() => { (window as any).__lose = true })
  await answer.hover()
  await answer.getByRole("button", { name: "React", exact: true }).click()
  await page.getByTestId("studio-chat-reaction-picker").getByRole("button", { name: "Like", exact: true }).click()
  await page.waitForFunction(() => (window as any).__toasts.length === 1)
  assert.equal(await answer.getByRole("button", { name: "From you: Like" }).count(), 0)
  assert.deepEqual(await page.evaluate(() => (window as any).__toasts), [{ kind: "error", message: "The reaction was not saved. Try again." }])
})

// interfata-3: the excerpt was cut at 400 UTF-16 units, so an emoji straddling
// the cut left half of it behind. The engine refuses a body with a lone half,
// and every reaction to that answer failed with "not saved".
test("an answer with an emoji at the cut sends a whole excerpt", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await bundle(), { initialCss: await motionRegressionCss(), language: "en", theme: "light" })
  const answer = page.getByTestId("emoji-row")
  await page.getByTestId("user-row").getByRole("img").waitFor()
  await answer.hover()
  await answer.getByRole("button", { name: "React", exact: true }).click()
  await page.getByTestId("studio-chat-reaction-picker").getByRole("button", { name: "Like", exact: true }).click()
  await answer.getByRole("button", { name: "From you: Like" }).waitFor()
  const excerpts = await page.evaluate(() => (window as any).__calls.filter((call: any) => call.method === "PATCH").map((call: any) => call.body.excerpt))
  assert.equal(excerpts.length, 1)
  assert.ok(excerpts[0].isWellFormed(), "the excerpt ends with half of an emoji")
  assert.equal(excerpts[0], "abcd ".repeat(80).slice(0, 399))
})

// Maintainer, 27 Dec 2026: the emoji comes first and the time and buttons stand on its line, not under it.
for (const [direction, width] of [["ltr", 720], ["rtl", 720], ["ltr", 320]] as const) test(`the emoji leads one line with the time and buttons: ${direction}, ${width} px`, async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await bundle(), {
    initialCss: await motionRegressionCss(), language: "en", theme: "dark", viewport: { width: width + 48, height: 720 },
  })
  await page.evaluate(([dir, size]) => {
    document.documentElement.dir = dir as string
    ;(document.querySelector("#root > div") as HTMLElement).style.width = `${size}px`
    ;(window as any).__stored.push({ target: "answer:run-1", emoji: "celebrate", by: "agent", at: "x" })
    ;(window as any).__reopen()
  }, [direction, width] as const)
  await page.getByTestId("answer-row").getByRole("img", { name: "From the agent: Celebrate" }).waitFor()
  const read = () => page.evaluate(() => ["user-row", "answer-row"].map(id => {
    const row = document.querySelector(`[data-testid='${id}']`)!
    const slot = row.querySelector("[data-testid='studio-chat-message-actions-slot']")!, actions = row.querySelector("[data-testid='studio-chat-message-actions']")!
    const edge = (node: Element) => { const box = node.getBoundingClientRect(); return [box.left, box.right, box.top + box.height / 2].map(Math.round) }
    const frame = row.getBoundingClientRect()
    return { emoji: edge(slot.querySelector("[data-reaction]")!), actions: edge(actions), inside: slot.scrollWidth <= slot.clientWidth + 1 && frame.right <= innerWidth,
      height: Math.round(frame.height), shown: getComputedStyle(actions).opacity }
  }))
  // The rows fade and the emoji grow into place when they arrive: read them settled.
  await page.waitForFunction(() => [...document.querySelectorAll("[data-reaction]")].every(chip => chip.getAnimations().every(({ playState }) => playState === "finished")))
  await page.waitForFunction(() => ["user-row", "answer-row"].map(id => getComputedStyle(document.querySelector(`[data-testid='${id}'] [data-testid='studio-chat-message-actions']`)!).opacity).join() === "1,0")
  const idle = await read()
  for (const row of idle) {
    assert.ok(Math.abs(row.emoji[2]! - row.actions[2]!) <= 1, JSON.stringify(row))
    assert.ok(direction === "ltr" ? row.emoji[1]! <= row.actions[0]! : row.emoji[0]! >= row.actions[1]!, JSON.stringify(row))
    assert.ok(row.inside, JSON.stringify(row))
  }
  assert.deepEqual(idle.map(row => row.shown), ["1", "0"], "the person's time and Copy stay beside the emoji; an answer's buttons wait for the pointer")
  await page.getByTestId("answer-row").hover()
  await page.waitForFunction(() => getComputedStyle(document.querySelector("[data-testid='answer-row'] [data-testid='studio-chat-message-actions']")!).opacity === "1")
  if (shotsFolder) await page.screenshot({ path: `${shotsFolder}/reactions-line-${direction}-${width}.png` })
  const hovered = await read()
  assert.deepEqual(hovered.map(({ shown: _, ...row }) => row), idle.map(({ shown: _, ...row }) => row), "nothing moves when the buttons show")
})
