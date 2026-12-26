import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * Activity > Outputs lists the files the conversation wrote. The report's entries come oldest first
 * (codevalanche-conversations/src/projection/reports.rs) and the list kept the first three, so after
 * a fourth file the newest work never appeared and nothing said more existed. The real panel runs;
 * only the network answers.
 */
const script = () => buildCodevalancheChromiumBundle({ stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/dynamic": "module.exports=()=>()=>null",
  "next/navigation": "const router={push(){},replace(){},refresh(){}};exports.useRouter=()=>router;exports.usePathname=()=>\"/\";exports.useSearchParams=()=>new URLSearchParams();" }, stubsByModule: {
  "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + "\ntranslator.has=key=>key in COPY;",
}, entry: `import React from"react";import{createRoot}from"react-dom/client";import{flushSync}from"react-dom";
  import{CodevalancheStudioPinnedActivitySummary as Summary}from"@/app/studio/_components/CodevalancheStudioPinnedActivitySummary";
  window.fetch=async()=>new Response(JSON.stringify({ok:false,error:"fixture"}),{status:503,headers:{"content-type":"application/json"}});
  window.__opened=[];const root=createRoot(document.getElementById("root"));
  window.__show=paths=>{const entries=paths.map((path,i)=>({id:"e"+i,kind:"agent",title:"t",body:"done",createdAt:new Date(1.76e12+i*1000).toISOString(),changedPaths:[path],relatedId:null}));
    flushSync(()=>root.render(<Summary workspaceId="w1" workspaceRoot="C:/p" conversationId="c1" open report={{workspaceId:"w1",workspaceName:"W",entries}} activityLedgerReport={null} conversationSummaries={[]} conversationTransientStates={{}} previewSession={null}
      onStopPreview={()=>{}} onOpenChanges={()=>{}} onOpenOutput={path=>window.__opened.push(path)} onOpenAutomations={()=>{}} onOpenBrowser={()=>{}} onOpenChange={()=>{}}/>))};
  window.__ready=true;` })

test("Outputs shows the newest files first and keeps the older ones one click away", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script())
  const rows = page.getByTestId("activity-output-file")
  const show = (paths: string[]) => page.evaluate(value => (window as any).__show(value), paths)
  await show(["src/a.ts", "src/b.ts"])
  await rows.first().waitFor()
  assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(node => (node as HTMLElement).title)), ["src/b.ts", "src/a.ts"])
  assert.equal(await page.getByTestId("activity-outputs-view-all").count(), 0, "a short list is whole")
  await show(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/a.ts", "src/e.ts"])
  assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(node => (node as HTMLElement).title)), ["src/e.ts", "src/a.ts", "src/d.ts"])
  await page.getByTestId("activity-outputs-view-all").click()
  const all = page.getByTestId("activity-outputs-all").getByRole("menuitem")
  await all.first().waitFor()
  assert.deepEqual(await all.allTextContents(), ["src/e.ts", "src/a.ts", "src/d.ts", "src/c.ts", "src/b.ts"])
  await all.last().click()
  assert.deepEqual(await page.evaluate(() => (window as any).__opened), ["src/b.ts"])
  assert.deepEqual(errors, [])
})
