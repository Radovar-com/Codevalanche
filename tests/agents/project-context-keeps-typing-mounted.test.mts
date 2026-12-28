// The panel is drawn again at every sign of life of an agent. The Context tab took each drawing for a
// new request: it dropped what it had read, and the box the person was writing in went away with it.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("instructions being written stay, with the cursor, while an agent works and while the project is read again", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
      import {CodevalancheStudioProjectContext as Context} from '@/app/studio/_components/CodevalancheStudioProjectContext';
      Object.assign(window,{__reads:0,__refuse:false,__gate:null});let text='Write simply',revision=1;
      window.fetch=async(url,init)=>{url=String(url);
        if(init?.method==='POST'){text=JSON.parse(init.body).text;revision++;return Response.json({ok:true,view:{}})}
        if(!url.includes('view=memory'))return Response.json({ok:false,error:'native_request_timeout'},{status:503});
        window.__reads++;if(window.__gate)await window.__gate.promise;
        if(window.__refuse)return Response.json({ok:false,error:'unauthorized'},{status:401});
        return Response.json({ok:true,view:{instructions:{text:url.includes('w2')?'Second project':text,revision,maxChars:12000},index:null,topics:[],limits:{fileBytes:262144,entries:200}}})};
      function App(){const [state,set]=React.useState({beat:0,workspaceId:'w1'});
        window.__beat=()=>flushSync(()=>set(now=>({...now,beat:now.beat+1})));window.__open=workspaceId=>flushSync(()=>set(now=>({...now,workspaceId})));
        return <Context key={state.workspaceId} workspaceId={state.workspaceId} conversationId="c1"/>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`,
  }), { viewport: { width: 700, height: 900 } })
  page.setDefaultTimeout(6_000)
  const box = page.getByRole("textbox", { name: "Instructions" })
  const beat = () => page.evaluate(() => (window as any).__beat())
  const reads = () => page.evaluate(() => (window as any).__reads as number)
  const save = page.getByRole("button", { name: "Save", exact: true })
  await box.waitFor()
  const before = await reads()
  await box.fill("")
  for (const letter of "Answer in French") { await page.keyboard.type(letter); await beat() }
  assert.equal(await box.inputValue(), "Answer in French")
  assert.equal(await box.evaluate(node => node === document.activeElement), true, "the cursor is still in the box")
  assert.equal(await reads(), before, "a new drawing is no reason to read the project again")

  // Saved, the project is read again: what is written meanwhile stays, and so does the box.
  await page.evaluate(() => { (window as any).__gate = Promise.withResolvers() })
  await save.click()
  await page.waitForFunction(count => (window as any).__reads > count, before)
  await box.press("End")
  await page.keyboard.type(", briefly")
  await beat()
  await page.evaluate(() => { const w = window as any; w.__gate.resolve(); w.__gate = null })
  await save.waitFor()
  assert.equal(await box.inputValue(), "Answer in French, briefly")
  assert.equal(await box.evaluate(node => node === document.activeElement), true)

  // Another project (the panel keys the tab by it) starts from its own words, and a refusal is still said.
  await page.evaluate(() => (window as any).__open("w2"))
  await page.waitForFunction(() => document.querySelector("textarea")?.value === "Second project")
  await page.evaluate(() => { (window as any).__refuse = true; (window as any).__open("w1") })
  await page.getByRole("button", { name: "Try again" }).waitFor()
  assert.equal(await box.count(), 0)
  assert.deepEqual(errors.filter(error => !/503|401/.test(error)), [])
})
