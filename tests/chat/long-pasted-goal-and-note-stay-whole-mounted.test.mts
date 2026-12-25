import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const LONG = Array.from({ length: 700 }, (_, i) => `Requirement ${i} of the brief.`).join("\n")
const stubsBySpec = { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": "exports.useRouter=()=>({refresh(){},push(){}});" }
const stubsByModule = { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB }
// A real paste: the clipboard text goes through the browser's own editing, which is what obeys (or cuts at) a field's limit.
const paste = async (page: any, field: any) => { await field.focus(); await page.keyboard.insertText(LONG) }

test("a long brief pasted as a new mission's goal reaches the Coordinator whole", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ stubsBySpec, stubsByModule, entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {CodevalancheStudioNewHubDialog} from "@/app/studio/_components/CodevalancheStudioNewHubDialog"
    import {readStoredComposerDraftState} from "@/app/studio/_components/containers/studioComposerDraftStorage"
    if(!crypto.randomUUID)crypto.randomUUID=()=>"00000000-0000-4000-8000-"+Math.random().toString(16).slice(2,14).padEnd(12,"0")
    const subject={tenantId:"t",userId:"u"}
    window.fetch=async()=>Response.json({ok:true})
    window.sent=()=>readStoredComposerDraftState(subject,"shop","coord","")?.body ?? null
    createRoot(document.getElementById("root")).render(<CodevalancheStudioNewHubDialog variant="hub" project={{workspaceId:"shop",name:"Shop"}} open onOpenChange={()=>{}}
      subject={subject} openCoordinator={async()=>"coord"} onCreated={()=>{window.created=true}}/>)
    window.__ready=true` }))
  await paste(page, page.getByTestId("new-hub-goal"))
  assert.equal(await page.getByTestId("new-hub-goal").inputValue(), LONG)
  await page.getByTestId("new-hub-create").click()
  await page.waitForFunction(() => (window as any).created)
  assert.equal(await page.evaluate(() => (window as any).sent()), LONG)
  assert.deepEqual(errors, [])
})

test("a note too long for the agent that takes over is kept whole and refused in words; a shorter one is sent whole", async t => {
  // missions_teamwork.rs, `take_over`: a note over 4,000 characters is taken as no note at all.
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ stubsBySpec, stubsByModule, entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {CodevalancheStudioAgentTakeover as Takeover} from "@/app/studio/_components/CodevalancheStudioAgentTakeover"
    window.received=[]
    window.fetch=async(url,init)=>{const body=JSON.parse(init?.body??"null")
      if(body?.action==="plan_options")return Response.json({ok:true,options:{agents:[],models:[{model:"small",name:"Small",tool:null,efforts:null}]}})
      const note=body.note?.trim(); window.received.push(note&&[...note].length<=4000?note:null)
      return Response.json({ok:true,takeover:{}})}
    createRoot(document.getElementById("root")).render(<Takeover workspaceId="w1" assignmentId="a" title="Work a" modelId="small" effort={null} onChanged={()=>{}}/>)
    window.__ready=true` }))
  await page.getByTestId("agent-takeover").click()
  await page.getByTestId("agent-takeover-model").waitFor()
  const dialog = page.getByTestId("agent-takeover-dialog"), note = dialog.getByRole("textbox")
  await paste(page, note)
  assert.equal(await note.inputValue(), LONG)
  await page.getByTestId("agent-takeover-dialog-confirm").click()
  await dialog.getByRole("alert").filter({ hasText: "Shorten the note" }).waitFor()
  assert.deepEqual(await page.evaluate(() => (window as any).received), [])
  const short = LONG.slice(0, 3_900)
  await note.fill(short)
  await page.getByTestId("agent-takeover-dialog-confirm").click()
  await dialog.waitFor({ state: "detached" })
  assert.deepEqual(await page.evaluate(() => (window as any).received), [short])
  assert.deepEqual(errors, [])
})
