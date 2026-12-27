import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS } from "../../lib/codevalanche/studio/studioUiStateDocument.ts"

test("Sort by reorders the one-list view at once, with the pointer still over the list", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React,{useState} from 'react'
      import {createRoot} from 'react-dom/client'
      import {CodevalancheStudioIndividualTasksSidebar} from '@/app/studio/_components/CodevalancheStudioIndividualTasksSidebar'
      import {useFocusOptions} from '@/app/studio/_components/CodevalancheStudioSidebarFocusOptions'
      window.fetch=async()=>Response.json({ok:true})
      const row=(title,created,updated)=>({workspace:{id:'w'},conversation:{id:title,title,workspaceId:'w',pinned:false,createdAt:'2026-11-0'+created+'T00:00:00Z',updatedAt:'2026-11-0'+updated+'T00:00:00Z'}})
      function App(){
        const [entries,setEntries]=useState([row('Beta',1,9),row('Gamma',2,5),row('Alpha',3,4)])
        const {options,update}=useFocusOptions('tasks','created')
        window.__add=()=>setEntries(rows=>[...rows,row('Delta',8,8)])
        return <CodevalancheStudioIndividualTasksSidebar entries={entries} view="flat" onViewChange={()=>{}} onNew={()=>{}} onSearch={()=>{}} options={options} updateOptions={update}
          renderRow={entry=><p data-testid="row">{entry.conversation.title}</p>}/>
      }
      window.__saved=[];window.addEventListener('codevalanche:durable-renderer-preference',event=>window.__saved.push(event.detail))
      const open=()=>{const root=createRoot(document.getElementById('root'));root.render(<App/>);return root}
      let root=open();window.__restart=()=>{root.unmount();root=open()}
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const rows = () => page.getByTestId("row").allTextContents()
  await page.getByTestId("row").first().hover()
  assert.deepEqual(await rows(), ["Alpha", "Gamma", "Beta"], "newest first by itself")
  await page.getByTestId("sidebar-focus-sort").click()
  const choose = async (name: string) => { await page.getByRole("menuitemradio", { name, exact: true }).click(); return rows() }
  assert.deepEqual(await choose("Name"), ["Gamma", "Beta", "Alpha"])
  assert.deepEqual(await choose("Ascending"), ["Alpha", "Beta", "Gamma"])
  assert.deepEqual(await choose("Date created"), ["Beta", "Gamma", "Alpha"])
  assert.deepEqual(await choose("Last updated"), ["Alpha", "Gamma", "Beta"])
  await choose("Date created")
  await choose("Descending")
  await page.evaluate(() => (window as any).__add())
  await page.getByTestId("row").nth(3).waitFor({ timeout: 2_000 })
  assert.deepEqual(await rows(), ["Delta", "Alpha", "Gamma", "Beta"], "a new task is on top at once")
  await choose("Name")
  await page.evaluate(() => (window as any).__restart())
  await page.getByTestId("row").first().waitFor()
  assert.deepEqual(await rows(), ["Gamma", "Beta", "Alpha"], "the chosen order is there after a restart")
  const kept = await page.evaluate(() => (window as any).__saved.at(-1))
  assert.ok((STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS as readonly string[]).includes(kept?.key), "the app keeps it for the next start")
  assert.deepEqual(JSON.parse(kept.value), { tasks: { sort: "name", direction: "desc", metadata: true } })
  assert.deepEqual(errors, [])
})
