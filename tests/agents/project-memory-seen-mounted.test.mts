import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// F08: after the project's folder moved, the Memory screen says what was found and what is missing, until the owner goes on.

const seen = (more: object) => ({ moved: "project", found: [], changed: [], unreadable: [], missing: [], version: "v1", ...more })
const six = ["MEMORY.md", "rules.md", "goal.md", "a.md", "b.md", "c.md"]

test("a moved memory says what was found, what differs and what is missing, and OK ends it", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioProjectsMemory as Memory} from '@/app/studio/_components/CodevalancheStudioProjectsMemory';
      import {TooltipProvider} from '@/components/ui/tooltip';
      window.__posts=[];const nobody=()=>{};
      window.fetch=async(url,init)=>{const q=new URL(String(url),'http://x').searchParams;
        if(init?.method==='POST'){window.__posts.push(JSON.parse(init.body));window.__seen=null;return Response.json({ok:true,view:null})}
        if(q.get('view')==='memory')return Response.json({ok:true,view:{instructions:{text:'',revision:1,maxChars:12000},index:null,topics:[],limits:{fileBytes:262144,entries:200},location:{inRepo:true,folder:'docs/project-memory/'},seen:window.__seen}});
        return Response.json({ok:true,view:{text:'',bytes:0,parts:[],earlier:[]}})};
      const root=createRoot(document.getElementById('root'));let n=0;
      window.__show=seen=>{window.__seen=seen;root.render(<TooltipProvider><Memory key={++n} workspaceId="w1" conversationId="c1" enabled onAuthorizationFailure={nobody}/></TooltipProvider>)};
      window.__show(null);window.__ready=true;`,
  }), { viewport: { width: 420, height: 900 } })
  page.setDefaultTimeout(8_000)
  const line = page.getByTestId("projects-memory-seen"), show = (value: unknown) => page.evaluate(value => (window as any).__show(value), value)
  const said = async (value: unknown, words: string) => {
    await show(value)
    await page.waitForFunction(words => document.querySelector("[data-testid=projects-memory-seen] p, p[data-testid=projects-memory-seen]")?.textContent?.replace(/[\u2068\u2069]/gu, "") === words, words)
  }
  await page.getByText("No memory files yet.").waitFor()
  assert.equal(await line.count(), 0, "nothing to say, nothing shown")
  await said(seen({ found: six }), "The project's folder changed. All the memory was found again.")
  await said(seen({ found: six, changed: ["design.md"], unreadable: ["notes.md"], missing: ["decisions.md", "lessons.md"] }),
    "The project's folder changed. Found again: MEMORY.md, rules.md, goal.md, and 3 files. Different from before: design.md. Could not be read: notes.md. Missing: decisions.md and lessons.md.")
  await said(seen({ moved: "memory", missing: ["rules.md"] }), "The memory is now read from another folder. Missing: rules.md.")
  await said({ folderUnreadable: true }, "The project's memory folder can't be read right now, so the app can't tell what is there and what is missing.")
  assert.equal(await line.getByRole("button").count(), 0, "nothing was compared, so there is nothing to accept")
  await said(seen({ moved: null, missing: ["decisions.md"] }), "Missing: decisions.md.")
  await line.getByRole("button", { name: "OK" }).click()
  await line.waitFor({ state: "detached" })
  assert.deepEqual(await page.evaluate(() => (window as any).__posts), [{ action: "memory_seen", version: "v1", conversationId: "c1" }])
  assert.deepEqual(errors, [])
})
