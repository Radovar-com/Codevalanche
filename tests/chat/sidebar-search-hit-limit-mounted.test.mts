import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * One search reads at most 1,000 matching messages per project. The search route keeps answering
 * with `nextCursor` while more remain (codevalanche-conversations/src/search/mod.rs), but the walk
 * stopped there and the conversations past it were missing without a word. The real reader, hooks
 * and search dialog run; only the network answers.
 */
const script = () => buildCodevalancheChromiumBundle({
  stubsBySpec: {
    "lucide-react": CODEVALANCHE_ICON_STUB, "next/dynamic": "module.exports=()=>()=>null",
    "next/link": 'module.exports=p=>require("react").createElement("a",{href:p.href},p.children)',
  },
  stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + "\ntranslator.has=key=>key in COPY;",
    "components/ui/confirm-dialog": "exports.ConfirmDialog=()=>null",
    "app/studio/_components/CodevalancheLogoutConfirmDialog": "exports.CodevalancheLogoutConfirmDialog=()=>null",
  },
  entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {CodevalancheStudioSidebarOverlays as Overlays} from "@/app/studio/_components/CodevalancheStudioSidebarOverlays"
    import {useCodevalancheStudioSidebarSearchResults as useResults} from "@/app/studio/_components/useCodevalancheStudioSidebarSearchResults"
    const ws={id:"w1",name:"Sample"}, at="2026-01-01T00:00:00.000Z"
    const conversations=[{id:"c0",title:"Newest",updatedAt:at,createdAt:at},{id:"c1",title:"Older",updatedAt:at,createdAt:at}]
    window.__requests=0
    window.fetch=async input=>{const url=new URL(String(input),"http://studio.test");if(!url.searchParams.has("q"))return new Response("{}",{status:404});window.__requests++
      const total=url.searchParams.get("q")==="common"?5000:37,limit=Number(url.searchParams.get("limit")),offset=Number(url.searchParams.get("cursor")??0)
      const results=Array.from({length:Math.max(0,Math.min(limit,total-offset))},(_,n)=>({conversationId:"c0",messageId:"m"+(offset+n),snippet:"text",createdAt:at,role:"user"}))
      return new Response(JSON.stringify({ok:true,results,nextCursor:offset+limit<total?String(offset+limit):null,totalMatches:total}),{status:200,headers:{"content-type":"application/json"}})}
    const list=[ws]
    function App(){const[query,setQuery]=React.useState("")
      const search=useResults({workspaces:list,selectedWorkspaceId:"w1",conversations,searchOpen:true,searchQuery:query})
      return <Overlays selectedWorkspace={ws} workspaces={list} projectWorkspaces={list} searchOpen searchQuery={query} setSearchQuery={setQuery} setSimpleOverlayOpen={()=>{}} closeStudioOverlay={()=>{}}
        {...search} projectPendingRename={null} projectRenameValue="" projectPendingRemoval={null} projectPendingArchive={null} archivedPendingDelete={null} isLogoutConfirmOpen={false}/>}
    createRoot(document.getElementById("root")).render(<App/>)
    window.__ready=true`,
})

test("a search that stops at its limit says so, and a complete one does not", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script())
  const field = page.getByRole("dialog").locator("input").first()
  const note = page.getByText("Result limit reached; narrow the query to see the rest.")
  const done = (requests: number) => page.waitForFunction(count => (window as any).__requests === count
    && document.querySelector("[data-testid=sidebar-search-results]")?.getAttribute("aria-busy") === "false", requests)
  // The rows are drawn one deferred render after the read ends.
  const found = page.getByRole("link", { name: /Newest/u })
  await field.fill("needle")
  await done(1)
  await found.waitFor()
  assert.equal(await note.count(), 0, "37 matches fit in one read")
  await field.fill("common")
  await done(6)
  await found.waitFor()
  assert.equal(await note.count(), 1, "4,000 matches were never read")
  await field.fill("needle")
  await done(7)
  assert.equal(await note.count(), 0, "the note belongs to its own search")
  assert.deepEqual(errors, [])
})
