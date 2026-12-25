// N39: the jump rail names each place in the reader's words, as the conversation draws it: no conversation or run ids and
// no `[codevalanche:…]` markers; and it is one stop of the Tab key, not one per message.
// Control: an ordinary message keeps its words.
import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioPromptTimelineItems } from "../../app/studio/_components/codevalancheStudioPromptTimelineModel.ts"

const entry = (id: string, body: string, minute: number, title = "") => ({ id, kind: "user", title, body, relatedId: null, status: null,
  createdAt: `2026-12-23T10:${String(minute).padStart(2, "0")}:00.000Z` })
const items = () => buildCodevalancheStudioPromptTimelineItems({ localEntries: [], serverEntries: [
  entry("message:m1", "Build the menu page", 0),
  entry("message:agent-coordination:missions:0123456789abcdef0123456789abcdef", "From Menu (cwc_idem_ab12), run run_missions_7:\n\n[codevalanche:missions.agentWaiting]", 1),
  entry("message:agent-coordination:sent:0123456789abcdef0123456789abcdee", "To Menu (cwc_idem_ab12), run run_missions_8:\n\nUse the large font.", 2),
] as unknown as Parameters<typeof buildCodevalancheStudioPromptTimelineItems>[0]["serverEntries"] })

test("probe_n39: the rail shows and reads no internal codes", () => {
  const [own, ...others] = items()
  assert.equal(own?.preview, "Build the menu page", "control: the owner's words are kept")
  assert.ok(others.length, "control: the agents' messages have their places")
  for (const { title, preview } of others) assert.doesNotMatch(`${title} | ${preview}`, /cwc_|run_missions|codevalanche:/u)
})

test("probe_n39: thirty messages are one Tab stop", async t => {
  const { page } = await mountMotionRegression(t, {
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `import React,{useRef} from 'react';import{createRoot}from'react-dom/client';
      import{CodevalancheStudioPromptTimeline as Rail}from'@/app/studio/_components/CodevalancheStudioPromptTimeline';
      const prompts=Array.from({length:30},(_,i)=>({id:'m'+i,role:'user',roleOrdinal:i,title:'Message '+i,preview:'Message '+i,createdAt:'2026-12-23T10:00:00.000Z'}));
      function App(){const ref=useRef(null);return <div style={{position:'relative',height:600}}><button id="before">Before</button>
        <Rail prompts={prompts} scrollContainerRef={ref}/><div id="scroll" ref={ref} style={{height:500,overflow:'auto'}}><div style={{margin:'0 200px'}}>Text</div></div><button id="after">After</button></div>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`,
  }, { viewport: { width: 900, height: 700 }, theme: "light", direction: "ltr", language: "en" })
  await page.getByTestId("prompt-timeline-tick").nth(29).waitFor()
  // Measured again now that the styles are in: with room beside the text the rail can be reached.
  await page.locator("#scroll").dispatchEvent("scroll")
  await page.locator('[data-testid="prompt-timeline"][data-crowded="false"]').waitFor()
  await page.locator("#before").focus()
  let stops = 0
  for (; stops < 40; stops++) {
    await page.keyboard.press("Tab")
    if (await page.evaluate(() => document.activeElement?.id === "after")) break
  }
  assert.equal(stops, 1, "Tab stops between the control before the rail and the one after it")
})
