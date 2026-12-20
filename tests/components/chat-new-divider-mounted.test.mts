// Mounted in real Chromium: the "New" line hook with real localStorage and
// real visibility changes (owner, 8 Nov 2026). Needs Playwright Chromium.
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const at = (minute: number) => new Date(Date.UTC(2026, 10, 8, 10, minute)).toISOString()

test("the New line shows above the first unseen answer, stays still while reading, and comes back after the window was away", async t => {
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close())
  const page = await browser.newPage()
  await page.addInitScript(() => {
    let state = "visible"
    Object.defineProperty(document, "visibilityState", { get: () => state, configurable: true })
    Object.assign(window, { __setVisible(value: boolean) { state = value ? "visible" : "hidden"; document.dispatchEvent(new Event("visibilitychange")) } })
  })
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
    import React,{useEffect,useState} from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';
    import{useCodevalancheChatNewMarker}from'@/app/studio/_components/transcript/useCodevalancheChatNewMarker';
    import{CodevalancheStudioNewMessagesDivider}from'@/app/studio/_components/transcript/CodevalancheStudioNewMessagesDivider';
    function Chat({conversationKey,turns,revision}){const anchor=useCodevalancheChatNewMarker(conversationKey,turns);const [settledRevision,setSettledRevision]=useState(0);const rows=[];let shown=false;
      useEffect(()=>setSettledRevision(revision),[revision]);
      for(const turn of turns){if(!shown&&anchor!==null&&turn.id===anchor){shown=true;rows.push(<CodevalancheStudioNewMessagesDivider key="new"/>)}rows.push(<p key={turn.id} data-turn={turn.id}>{turn.id}</p>)}
      return <div data-testid="chat" data-revision={settledRevision}>{rows}</div>}
    const root=createRoot(document.getElementById('root'));
    let revision=0;
    window.__render=(conversationKey,turns)=>{
      revision++;
      flushSync(()=>root.render(<Chat key={conversationKey} conversationKey={conversationKey} turns={turns} revision={revision}/>));
      return revision;
    };
    window.__order=()=>[...document.querySelectorAll('[data-testid=chat] > *')].map(e=>e.dataset.turn??e.getAttribute('aria-label'));
    window.__ready=true;` })
  const fixture = await openCodevalancheChromiumBundle(t, script, { page })
  const turns = [
    { id: "u1", role: "user", createdAt: at(0) }, { id: "a1", role: "assistant", createdAt: at(1) },
    { id: "u2", role: "user", createdAt: at(5) }, { id: "a2", role: "assistant", createdAt: at(6) },
  ]
  await page.evaluate(seen => localStorage.setItem("codevalanche.chat.seen.v1:coord", String(seen)), Date.parse(at(2)))
  const divider = page.getByRole("separator", { name: "New" })
  const show = async (key: string, list: typeof turns) => {
    const revision = await page.evaluate(([k, l]) => (window as any).__render(k, l), [key, list] as const)
    await page.locator(`[data-testid="chat"][data-revision="${revision}"]`).waitFor()
    return page.evaluate(() => (window as any).__order())
  }

  assert.deepEqual(await show("coord", turns), ["u1", "a1", "u2", "New", "a2"], "the line sits above the first answer after the last look")
  assert.equal(await divider.count(), 1)
  assert.equal(await page.evaluate(() => localStorage.getItem("codevalanche.chat.seen.v1:coord")), String(Date.parse(at(6))), "what was shown now counts as seen")

  const more = [...turns, { id: "a3", role: "assistant", createdAt: at(7) }]
  assert.deepEqual(await show("coord", more), ["u1", "a1", "u2", "New", "a2", "a3"], "an answer that arrives while reading does not move the line")

  assert.deepEqual(await show("side", turns), ["u1", "a1", "u2", "a2"], "the side chat opened for the first time has no line")
  await page.evaluate(() => (window as any).__setVisible(false))
  const away = [...turns, { id: "u3", role: "user", createdAt: at(8) }, { id: "a4", role: "assistant", createdAt: at(9) }]
  assert.deepEqual(await show("side", away), ["u1", "a1", "u2", "a2", "u3", "a4"], "no line yet while the window is away")
  await page.evaluate(() => (window as any).__setVisible(true))
  await divider.waitFor()
  assert.deepEqual(await page.evaluate(() => (window as any).__order()), ["u1", "a1", "u2", "a2", "u3", "New", "a4"], "coming back shows the line above the answer that came while away")

  assert.deepEqual(await show("coord", more), ["u1", "a1", "u2", "a2", "a3"], "reopened after reading: no old line")
  assert.deepEqual(fixture.errors, [])
})
