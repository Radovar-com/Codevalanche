// Execuție 36 (COR-K), Neon Coordinator 8 / audit row 1: one Coordinator correction changed two replies that held the
// same phrase ("PDF gata"): the list went to every message and was applied by text. A correction now names its message
// (`messageAt`, from the engine); only that message, at the first place of the words, is drawn corrected. The other,
// identical reply stays intact, also after reopening the conversation from its saved history.
import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { applyCodevalancheCoordinatorCorrections as apply } from "../../app/studio/_components/codevalancheStudioCoordinatorCorrections.ts"

const FIRST = "2026-12-05T10:00:00.000Z", SECOND = "2026-12-05T10:05:00.000Z"
const label = (text: string) => `[Corrected: ${text}]`
const body = "Raport: PDF gata, trimis la client."

test("COR-K: one correction, two older replies with the same phrase: 1 of 2 changed, the named one", () => {
  const corrections = [{ wrong: "PDF gata", correction: "PDF-ul are o pagină lipsă", atMs: Date.parse("2026-12-05T10:10:00Z"), messageAt: SECOND }]
  const drawn = [FIRST, SECOND].map(at => apply({ body, createdAtMs: Date.parse(at), corrections, label }))
  assert.deepEqual(drawn.map(item => item !== null), [false, true], "only the named reply changes")
  assert.equal(drawn[1], String.raw`Raport: ~~PDF gata~~ *\[Corrected: PDF-ul are o pagină lipsă\]*, trimis la client.`)
  // Its message left the conversation (engine: messageAt null): nothing is struck anywhere.
  const lost = [{ ...corrections[0]!, messageAt: null }]
  assert.deepEqual([FIRST, SECOND].map(at => apply({ body, createdAtMs: Date.parse(at), corrections: lost, label })), [null, null])
})

test("COR-K: the same phrase twice in the named reply: only the first place is corrected", () => {
  const corrections = [{ wrong: "PDF gata", correction: "lipsește o pagină", atMs: Date.parse("2026-12-05T10:10:00Z"), messageAt: FIRST }]
  const drawn = apply({ body: "PDF gata. Repet: PDF gata.", createdAtMs: Date.parse(FIRST), corrections, label })!
  assert.equal(drawn.split("~~PDF gata~~").length - 1, 1)
  assert.match(drawn, /Repet: PDF gata\.$/u)
})

test("COR-K: mounted — two identical Coordinator replies, one correction; after reopening from saved history the second stays intact", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsBySpec: { "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();",
      "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('No diagrams')}};" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": `${CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}\ntranslator.has = key => key in COPY;`,
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=> 'ltr';",
    },
    entry: `import React from 'react';import{createRoot}from'react-dom/client';
      import{TooltipProvider}from'@/components/ui/tooltip';
      import{CodevalancheStudioCoordinatorContext as Context}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import{ChatMessage}from'@/app/studio/_components/CodevalancheStudioChatTimeline';
      const noop=()=>{};
      window.fetch=async()=>Response.json({ok:false},{status:404});
      // The saved history: two replies with the same words (what the conversation store gives back on reopening).
      const saved=[{id:'reply-1',createdAt:'${FIRST}'},{id:'reply-2',createdAt:'${SECOND}'}];
      const corrections=[{wrong:'PDF gata',correction:'PDF-ul are o pagină lipsă',atMs:Date.parse('2026-12-05T10:10:00Z'),messageAt:'${SECOND}'}];
      const root=createRoot(document.getElementById('root'));
      window.__open=()=>{const surface={workspaceId:'w',conversationId:'coord',overview:{threads:[],tasks:[],corrections}};
        const props={role:'assistant',title:'Coordinator',workspaceId:'w',workspaceRoot:'C:/Shop',changedPaths:[],changedFiles:[],changedFileDiffs:[],onCopy:noop,onToggleChangedFiles:noop,conversationId:'coord'};
        root.render(<TooltipProvider><Context.Provider value={surface}><main style={{maxWidth:720,padding:16}}>
          {saved.map(m=><section key={m.id} data-case={m.id}><ChatMessage {...props} id={m.id} createdAt={m.createdAt} body='${body}'/></section>)}
        </main></Context.Provider></TooltipProvider>)};
      window.__close=()=>root.render(null);
      window.__open();window.__ready=true;`,
  }, { viewport: { width: 900, height: 700 }, theme: "light", direction: "ltr", language: "en" })
  const check = async (when: string) => {
    await page.locator('[data-case="reply-2"] del').first().waitFor()
    assert.equal(await page.locator('[data-case="reply-1"] del').count(), 0, `${when}: the other, identical reply has no strike`)
    assert.equal(await page.getByTestId("coordinator-corrected-message").count(), 1, `${when}: one changed reply`)
    assert.equal(await page.getByTestId("coordinator-corrected-message").getAttribute("data-message-id"), "reply-2")
    assert.match(await page.locator('[data-case="reply-1"]').innerText(), /Raport: PDF gata, trimis la client\./u)
    assert.match(await page.locator('[data-case="reply-2"]').innerText(), /PDF-ul are o pagină lipsă/u)
  }
  await check("live")
  await page.evaluate(() => { (window as any).__close(); (window as any).__open() })
  await check("after reopening")
  assert.deepEqual(errors, [])
})
