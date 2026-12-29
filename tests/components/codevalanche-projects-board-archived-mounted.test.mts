import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { listCodevalancheStudioProjectBoard, matchesCodevalancheStudioProjectBoardFilter } from "../../app/studio/_components/codevalancheStudioHomeBoardsModel.ts"

// Owner, 10 Nov 2026 (Missions → Projects, step 3): the Projects board gets "With coordinator"
// and "Archived"; an archived project is listed only there and comes back from there.

const idle = { waiting: 0, errors: 0, working: false }
const item = (id: string, extra: { coordinator?: boolean; archived?: boolean; favorite?: boolean } = {}) =>
  ({ id, name: id, status: idle, favorite: extra.favorite ?? false, lastActivityAt: null, ...extra })

test("rules: an archived project is out of every list but Archived; With coordinator means a coordinator that is on", () => {
  const items = [item("a"), item("b", { coordinator: true }), item("c", { archived: true, coordinator: true, favorite: true })]
  const ids = (filter: Parameters<typeof matchesCodevalancheStudioProjectBoardFilter>[1]) =>
    listCodevalancheStudioProjectBoard(items, { filter, sort: "name", search: "" }).map(entry => entry.id)
  assert.deepEqual(ids("all"), ["a", "b"])
  assert.deepEqual(ids("coordinator"), ["b"])
  assert.deepEqual(ids("favorites"), [], "archived stays out of Favorites too")
  assert.deepEqual(ids("archived"), ["c"])
})

async function fixture(t: any) {
  return openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioProjectsBoard} from '@/app/studio/_components/CodevalancheStudioHomeBoards';
      import {useCodevalancheStudioArchivedProjects} from '@/app/studio/_components/project-settings/useCodevalancheStudioArchivedProjects';
      localStorage.setItem('codevalanche-studio:archived-projects:v1', JSON.stringify({old: 1}));
      // MENIURI-24n (T1): the chats "Archive project" archived come back with it.
      localStorage.setItem('codevalanche-studio:archived-project-chats:v1', JSON.stringify({old: ['c1', 'c2']}));
      window.__patches=[];window.fetch=async(url,init)=>{if(init?.method==='PATCH')window.__patches.push([String(url),JSON.parse(String(init.body))]);return new Response(JSON.stringify(init?.method==='PATCH'?{ok:true}:{ok:true,conversations:['c1','c2','c3'].map(id=>({id,title:id,archived:true,deletedAt:null}))}),{status:200,headers:{'content-type':'application/json'}})};
      const base=[
        {id:'plain',name:'Plain',favorite:false,conversationCount:1,lastActivityAt:null},
        {id:'coord',name:'Coordinated',favorite:false,conversationCount:2,lastActivityAt:null,coordinator:true},
        {id:'old',name:'Old shop',favorite:false,conversationCount:4,lastActivityAt:null},
      ];
      function Fixture(){const archived=useCodevalancheStudioArchivedProjects();
        return <CodevalancheStudioProjectsBoard projects={base.map(p=>({...p,archived:p.id in archived}))} onOpen={id=>{window.__opened=id}} onToggleFavorite={()=>{}}/>}
      const slot=document.createElement('div');slot.id='codevalanche-studio-board-slot';document.body.appendChild(slot);
      createRoot(document.getElementById('root')).render(<Fixture/>);globalThis.__ready=true;
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioProjectTabBar": `exports.useCodevalancheStudioProjectStatuses=()=>()=>({waiting:0,errors:0,working:false});`,
      "app/studio/_components/CodevalancheStudioVisualPicker": `exports.ProjectCover=()=>null;`,
      "app/studio/_components/CodevalancheStudioProjectIcon": `exports.CodevalancheStudioProjectIcon=()=>null;`,
      "app/studio/_components/ProviderIcon": `exports.ProviderIcon=()=>null;`,
    },
  }))
}

const names = (page: any) => page.locator('[data-testid="board-project-tile"][title], [data-testid="board-project-row"][title]').evaluateAll((nodes: Element[]) => nodes.map(node => node.getAttribute("title")))

test("board: With coordinator and Archived filters; Bring back returns the project to All", async t => {
  const { page, errors } = await fixture(t)
  await page.getByTestId("board-projects").waitFor()
  assert.deepEqual((await names(page)).sort(), ["Coordinated", "Plain"], "archived is not in All")
  await page.getByRole("radio", { name: /With coordinator/ }).click()
  assert.deepEqual(await names(page), ["Coordinated"])
  await page.getByRole("radio", { name: /Archived/ }).click()
  assert.deepEqual(await names(page), ["Old shop"])
  assert.equal(await page.getByTestId("board-project-favorite").count(), 0, "an archived card offers only Bring back")
  await page.getByTestId("board-project-unarchive").click()
  // Gone from Archived at once; the stored list no longer has it.
  await page.getByTestId("board-empty").waitFor()
  assert.equal(await page.evaluate(() => localStorage.getItem("codevalanche-studio:archived-projects:v1")), "{}")
  await page.waitForFunction(() => localStorage.getItem("codevalanche-studio:archived-project-chats:v1") === "{}")
  const patches = await page.evaluate(() => (window as any).__patches)
  assert.deepEqual(patches.map(([url, body]: [string, unknown]) => [url.split("/conversations/")[1], body]).sort(), [["c1", { archived: false }], ["c2", { archived: false }]],
    "Bring back unarchives exactly the chats the project's archive archived")
  await page.getByRole("radio", { name: /^All/ }).click()
  assert.deepEqual((await names(page)).sort(), ["Coordinated", "Old shop", "Plain"])
  // With nothing archived, the Archived chip is not offered any more.
  assert.equal(await page.getByRole("radio", { name: /Archived/ }).count(), 0)
  assert.deepEqual(errors, [])
})

test("project filters hide empty choices but keep All and the selection when its last project leaves", async t => {
  const { page, errors } = await fixture(t)
  await page.getByTestId("board-projects").waitFor()
  const filters = page.locator('[data-slot="chip-group"]').filter({ has: page.getByRole("radio", { name: /^All/ }) })
  const choices = () => filters.getByRole("radio").allTextContents()
  assert.deepEqual(await choices(), ["All2", "With coordinator1", "Archived1"])
  await filters.getByRole("radio", { name: /^Archived/ }).click()
  await page.getByTestId("board-project-unarchive").click()
  await page.getByTestId("board-empty").waitFor()
  assert.deepEqual(await choices(), ["All3", "With coordinator1", "Archived0"])
  assert.equal(await filters.getByRole("radio", { checked: true }).textContent(), "Archived0")
  await filters.getByRole("radio", { name: /^All/ }).click()
  assert.deepEqual(await choices(), ["All3", "With coordinator1"])
  assert.deepEqual(errors, [])
})
