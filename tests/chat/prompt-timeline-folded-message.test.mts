import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * A long conversation mounts only its latest turns, but the rail beside it draws one tick for every
 * loaded message. A tick for a folded message found no element and the click did nothing. The real
 * rail, transcript window hook and reveal request run here.
 */
const script = () => buildCodevalancheChromiumBundle({ stubsByModule: {
  "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + "\ntranslator.has=key=>key in COPY;",
}, entry: `import React from"react";import{createRoot}from"react-dom/client";
  import{CodevalancheStudioPromptTimeline as Rail}from"@/app/studio/_components/CodevalancheStudioPromptTimeline";
  import{useCodevalancheTranscriptWindow}from"@/app/studio/_components/transcript/useCodevalancheTranscriptWindow";
  import{buildScopedTranscriptAnchorId}from"@/app/studio/_components/transcript/markerResolution";
  const ids=Array.from({length:150},(_,i)=>"m"+i),prompts=ids.map((id,i)=>({id,role:"user",roleOrdinal:i,title:id,preview:"message "+i,createdAt:""}));
  function App(){const scroll=React.useRef(null);const w=useCodevalancheTranscriptWindow({conversationKey:"c1",totalTurns:ids.length,turnMessageIds:ids});
    return <div style={{position:"relative",width:900,height:400}}><Rail prompts={prompts} scrollContainerRef={scroll} surfaceId="s1" conversationKey="c1"/>
      <div ref={scroll} data-testid="scroll" style={{height:400,overflow:"auto",paddingLeft:100}}><div>{ids.slice(w.window.renderedFrom).map(id=><article key={id} id={buildScopedTranscriptAnchorId("s1",id)} data-id={id} data-testid="studio-chat-message-user" style={{height:120}}>{id}</article>)}</div></div></div>}
  createRoot(document.getElementById("root")).render(<App/>);window.__ready=true;` })

test("a tick on the rail opens the folded part of the conversation and lands on its message", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script())
  const click = (index: number) => page.evaluate(n => (document.querySelectorAll('[data-testid="prompt-timeline-tick"]')[n] as HTMLElement).click(), index)
  const offset = (id: string) => page.evaluate(name => {
    const row = document.querySelector(`[data-id="${name}"]`)
    return row ? Math.round(row.getBoundingClientRect().top - document.querySelector("[data-testid=scroll]")!.getBoundingClientRect().top) : null
  }, id)
  const lands = (id: string) => page.waitForFunction(name => {
    const row = document.querySelector(`[data-id="${name}"]`), view = document.querySelector("[data-testid=scroll]")!
    // The first row on the screen cannot leave 20px above itself.
    return row && Math.abs(row.getBoundingClientRect().top - view.getBoundingClientRect().top - Math.min(20, view.scrollTop)) <= 1
  }, id, { timeout: 5_000 }).then(() => true, () => false)
  assert.equal(await offset("m10"), null, "the message is folded")
  await click(120)
  assert.equal(await lands("m120"), true, "a mounted message is reached as before")
  await click(10)
  assert.equal(await lands("m10"), true, "the click opens the folded part and lands on the message")
  await click(5)
  await click(140)
  assert.equal(await lands("m140"), true, "the last click wins over a jump still waiting for its message")
  assert.deepEqual(errors, [])
})
