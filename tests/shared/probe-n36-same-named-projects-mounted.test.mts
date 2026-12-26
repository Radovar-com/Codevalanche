// N36: two projects may have the same name; their folders differ. The project tabs already tell
// them apart by folder. "Pages" and "Activity" must do so too: the owner must be able to tell
// which project a page, a filter or a request belongs to.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const projects = (second: string) => [
  { id: "one", name: "shop", rootDir: "/work/client-a/shop" },
  { id: "two", name: second, rootDir: "/work/client-b/" + second },
]
const words = (value: string | null) => (value ?? "").replace(/\s+/g, " ").trim()

async function pagesScreen(t: any, second: string) {
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioProjectTabBar": `exports.useCodevalancheStudioProjectStatuses=()=>()=>({waiting:0,errors:0,working:false});`,
      "app/studio/_components/CodevalancheStudioVisualPicker": `exports.ProjectCover=()=>null;`,
      "app/studio/_components/CodevalancheStudioProjectIcon": `exports.CodevalancheStudioProjectIcon=()=>null;`,
      "app/studio/_components/ProviderIcon": `exports.ProviderIcon=()=>null;`,
      "app/studio/_components/CodevalancheStudioPageThumbnail": `exports.PageThumbnail=()=>null;exports.FrameImage=()=>null;`,
      "app/studio/_components/CodevalancheStudioPublishedBoardCard": `exports.BoardThumbnail=()=>null;`,
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioPagesBoard} from '@/app/studio/_components/CodevalancheStudioPagesBoard';
      window.fetch=async url=>{const id=String(url).split('/workspaces/')[1].split('/')[0];return Response.json({ok:true,workspaceId:id,documents:[],boards:[],pages:[
        {pageId:'p-'+id,title:'Weekly plan',latestVersion:1,kind:'html',supported:true,createdAt:'2026-12-20T10:00:00Z',createdBy:{agent:'codex',conversationId:null}}]})};
      const slot=document.createElement('div');slot.id='codevalanche-studio-board-slot';document.body.appendChild(slot);
      createRoot(document.getElementById('root')).render(<CodevalancheStudioPagesBoard projects={${JSON.stringify(projects(second))}} onOpen={()=>{}}/>);window.__ready=true;`,
  }))
  page.setDefaultTimeout(8_000)
  await page.getByTestId("board-page").nth(1).waitFor()
  const read = (nodes: Element[]) => nodes.map(node => `${node.getAttribute("aria-label") ?? ""} ${node.textContent ?? ""} ${node.getAttribute("title") ?? ""}`)
  const filters = (await page.getByRole("radio").evaluateAll(read)).map(words)
  // The first chip is "All".
  return { filters: filters.slice(-2), cards: (await page.getByTestId("board-page").evaluateAll(read)).map(words) }
}

async function activity(t: any, second: string) {
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
    },
    entry: `
      import React from "react";import {createRoot} from "react-dom/client"
      import {AgentActivity} from "@/app/studio/_components/AgentActivity"
      window.fetch=async()=>Response.json({ok:true,settings:{}})
      const live=(workspaceId,conversationId,more)=>({workspaceId,conversationId,liveness:"live",summary:"Build",activeChildCount:0,runId:workspaceId+conversationId,...more})
      const running=["one","two"].flatMap(id=>[live(id,"asks",{needsAttention:"question",attentionId:"q-"+id}),live(id,"works")])
      createRoot(document.getElementById("root")).render(<AgentActivity projects={${JSON.stringify(projects(second))}} running={running} overview={new Map()} approvals={new Map()} onOpen={()=>{}}/>)
      window.__ready=true`,
  }), { viewport: { width: 420, height: 720 } })
  page.setDefaultTimeout(8_000)
  await page.getByTestId("agent-activity").click()
  await page.getByTestId("agent-activity-project").nth(1).waitFor()
  return {
    headings: (await page.getByTestId("agent-activity-project").locator("h3").allTextContents()).map(words),
    working: (await page.locator('[data-testid="agent-activity-row"][data-status="working"]').allTextContents()).map(words),
  }
}
const distinct = (list: string[]) => list.length === 2 && list[0] !== list[1]

test("control: projects with different names are told apart in Pages and in Activity", async t => {
  const pages = await pagesScreen(t, "docs"), panel = await activity(t, "docs")
  assert.deepEqual([pages.filters, pages.cards, panel.headings, panel.working].map(distinct), [true, true, true, true], JSON.stringify({ pages, panel }))
})

test("Pages: two projects of the same name have different filters and cards", async t => {
  const shown = await pagesScreen(t, "shop")
  assert.deepEqual({ filters: distinct(shown.filters), cards: distinct(shown.cards) }, { filters: true, cards: true }, JSON.stringify(shown))
})

test("Activity: two projects of the same name have different headings and rows", async t => {
  const shown = await activity(t, "shop")
  assert.deepEqual({ headings: distinct(shown.headings), working: distinct(shown.working) }, { headings: true, working: true }, JSON.stringify(shown))
})
