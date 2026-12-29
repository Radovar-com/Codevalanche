import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// missions.rs answers a view as {ok:true, view} and a failure as {ok:false, error} with its status.
const usage = { total: 1, share: 0.25, projectNewTokens: 2000, runCount: 1, reportedRunCount: 1, turns: [],
  used: { totalTokens: 1200, inputTokens: null, outputTokens: 200, cacheReadTokens: 700, cacheWriteTokens: 100, cacheHitRate: 0.7, inputNewTokens: 200, newTokens: 500, turns: 1 } }
const mount = async (t: test.TestContext) => openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
  stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {CodevalancheStudioProjectsMemory as Memory} from '@/app/studio/_components/CodevalancheStudioProjectsMemory';
    import {CodevalancheStudioThreadUsage as Line} from '@/app/studio/_components/CodevalancheStudioThreadUsage';
    window.__down=0;let text='Write simply',revision=1;const nobody=()=>{};
    window.fetch=async(url,init)=>{url=String(url);
      if(init?.method==='POST'){const body=JSON.parse(init.body);if(body.expectedRevision!==revision)return Response.json({ok:false,error:'projects_instructions_revision_stale'},{status:409});
        text=body.text;revision++;return Response.json({ok:true,view:{}})}
      if(window.__down)return Response.json({ok:false,error:window.__down===401?'unauthorized':'native_request_timeout'},{status:window.__down});
      if(url.includes('view=memory'))return Response.json({ok:true,view:{instructions:{text,revision,maxChars:12000},index:null,
        topics:[{name:'style.md',path:'docs/project-memory/style.md',sizeBytes:5,updatedAt:'2026-12-01T00:00:00.000Z'}],limits:{fileBytes:262144,entries:200}}});
      if(url.includes('view=turns'))return Response.json({ok:true,view:${JSON.stringify(usage)}});
      return Response.json({ok:true,view:{text:'x',bytes:1,parts:[],earlier:[]}})};
    function App(){const [line,setLine]=React.useState('1');window.__line=setLine;
      return <><Line workspaceId="w1" assignmentId="a" title="Fix login" line={line}/><Memory workspaceId="w1" conversationId="c1" enabled onAuthorizationFailure={nobody}/></>}
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`,
}), { viewport: { width: 700, height: 900 } })
const down = (page: any, status: number) => page.evaluate((status: number) => { (window as any).__down = status }, status)

test("instructions saved while the next read fails stay on screen, with the failure and Try again", async t => {
  const { page, errors } = await mount(t)
  page.setDefaultTimeout(6_000)
  const box = page.getByRole("textbox", { name: "Instructions" })
  await box.fill("Write in French")
  await down(page, 503)
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await page.getByTestId("projects-memory-stale").waitFor()
  assert.equal(await box.inputValue(), "Write in French")
  await page.getByRole("button", { name: "style.md" }).waitFor()
  await down(page, 0)
  await page.getByTestId("projects-memory-stale").getByRole("button").click()
  await page.getByTestId("projects-memory-stale").waitFor({ state: "detached" })
  assert.equal(await box.inputValue(), "Write in French")
  // The failure goes away when the new read starts; Save goes away when it answers.
  await page.getByRole("button", { name: "Save", exact: true }).waitFor({ state: "detached" })
  assert.deepEqual(errors.filter(error => !error.includes("503")), [])
})

test("an agent's tokens stay on its line when a later read fails; a refused read keeps nothing", async t => {
  const { page } = await mount(t)
  page.setDefaultTimeout(6_000)
  const line = page.getByTestId("thread-usage")
  await line.waitFor()
  const read = async (status: number, value: string) => {
    await down(page, status)
    const answered = page.waitForFunction(() => (window as any).__answered === true)
    await page.evaluate(value => { const w = window as any, inner = w.fetch; w.__answered = false
      w.fetch = async (...args: any[]) => { const answer = await inner(...args); setTimeout(() => { w.__answered = true }, 50); return answer }
      w.__line(value) }, value)
    await answered
  }
  await read(503, "2")
  assert.equal(await line.count(), 1)
  await line.click()
  await page.getByTestId("thread-usage-dialog").getByRole("alert").waitFor()
  await page.keyboard.press("Escape")
  await read(401, "3")
  await line.waitFor({ state: "detached" })
})
