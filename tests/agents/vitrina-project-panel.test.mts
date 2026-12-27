import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const stubs = { stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } }

test("Vitrina shows the project panel with one thread in every section", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ ...stubs, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {CodevalancheVitrinaProjectPanelExample as Example} from '@/app/studio/vitrina/_components/CodevalancheVitrinaProjectPanelExample';
    window.fetch=async()=>Response.json({ok:false},{status:404});createRoot(document.getElementById('root')).render(<Example/>);window.__ready=true;` }), { viewport: { width: 620, height: 700 } })
  page.setDefaultTimeout(8_000)
  await page.getByTestId("team-list").waitFor()
  const sections = await page.locator("[data-testid^='team-section-']").evaluateAll(all => all.map(one => `${one.getAttribute("data-testid")!.slice(13)}: ${one.querySelectorAll("a").length}`))
  assert.deepEqual(sections, ["decide: 1", "attention: 1", "working: 1", "waiting: 1", "check: 1", "finished: 1"])
  await page.getByTestId("team-search").fill("mail")
  await page.waitForFunction(() => document.querySelectorAll("[data-testid^='team-section-']").length === 1)
  assert.deepEqual(errors, [])
})

test("the Memory settings open what the next agent receives, for this project", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ ...stubs, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {CodevalancheStudioProjectsMemory as Memory} from '@/app/studio/_components/CodevalancheStudioProjectsMemory';
    window.__urls=[];const nobody=()=>{};
    window.fetch=async url=>{url=String(url);window.__urls.push(url);
      if(url.includes('view=memory'))return Response.json({ok:true,view:{instructions:{text:'Write simply',revision:1,maxChars:12000},index:null,topics:[],limits:{fileBytes:262144,entries:200},location:undefined,cliContext:undefined}});
      return Response.json({ok:true,view:{text:'Rule: write simply',bytes:18,parts:[],earlier:[]}})};
    createRoot(document.getElementById('root')).render(<Memory workspaceId="w1" conversationId="c1" enabled onAuthorizationFailure={nobody}/>);window.__ready=true;` }), { viewport: { width: 800, height: 900 } })
  page.setDefaultTimeout(8_000)
  await page.getByTestId("start-memory").waitFor()
  const before = await page.evaluate(() => (window as any).__urls.length)
  await page.getByTestId("start-memory").click()
  await page.getByTestId("start-memory-dialog").getByText("Rule: write simply").waitFor()
  const asked: string[] = await page.evaluate(from => (window as any).__urls.slice(from), before)
  assert.equal(asked.length, 1)
  assert.match(asked[0], /\/workspaces\/w1\//)
  assert.doesNotMatch(asked[0], /assignmentId/)
  assert.deepEqual(errors, [])
})
