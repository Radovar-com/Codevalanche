// Every letter typed is announced for the crash-safe session record. The shell held that record's state, so each letter
// redrew the whole window, the sidebar with every conversation included.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const entry = `
import React from "react"
import {createRoot} from "react-dom/client"
import {CodevalancheStudioSessionAutosave as Autosave, CodevalancheStudioSessionAutosaveStatus as Status, createCodevalancheStudioSessionAutosaveView as createView} from "@/app/studio/_components/CodevalancheStudioSessionAutosave"
import {CodevalancheSessionSaveIndicator as Indicator} from "@/app/studio/_components/CodevalancheSessionSaveIndicator"
import {writeStoredComposerDraftState, buildStudioChatComposerDraft} from "@/app/studio/_components/containers/studioComposerDraftStorage"
const subject={tenantId:"t",userId:"u"}
window.saves=[];window.shellDraws=0;window.refuse=false
window.fetch=async (_url,init)=>{
  const saved=JSON.parse(init.body)
  if(window.refuse) return Response.json({ok:false,error:"disk_full"},{status:500})
  window.saves.push(saved)
  return Response.json({ok:true,state:"saved",revision:saved.revision,savedAt:saved.savedAt})
}
window.type=body=>writeStoredComposerDraftState(subject,"w","c",buildStudioChatComposerDraft({body,modelId:"",mode:"agent",attachments:[],workspaceRevision:""}))
function Shell(){
  window.shellDraws++
  const [view]=React.useState(createView)
  const [open,setOpen]=React.useState(true)
  window.setOpen=setOpen
  const autosave=<Autosave view={view} source={{subject,workspaceId:"w",workspaceLabel:"W",workspaceRoot:"/w",conversationId:"c",modelAuthorityIdentity:"m"}}
    save={{writerId:"window_shell",enabled:true}}/>
  return open ? <>{autosave}<Status view={view}>{saving=><Indicator status={saving.status} onRetry={saving.retry} onTakeOver={saving.takeOver}/>}</Status></> : <>{autosave}<p>empty</p></>
}
createRoot(document.getElementById("root")).render(<Shell/>)
window.__ready=true
`

test("a typed letter is saved without redrawing the shell, and a refused save still shows", async (t) => {
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ entry }), { origin: "http://127.0.0.1" })
  await page.waitForFunction(() => (window as any).saves.length > 0)
  const before = await page.evaluate(() => (window as any).shellDraws)
  for (const body of ["h", "he", "hel", "hello"]) await page.evaluate((text) => (window as any).type(text), body)
  await page.waitForFunction(() => (window as any).saves.at(-1).draft?.body === "hello", null, { timeout: 5000 })
  assert.equal(await page.evaluate(() => (window as any).shellDraws), before, "typing redrew the shell")

  // The other return of the shell keeps the same writer: the record goes on, it does not start again.
  const revision = await page.evaluate(() => (window as any).saves.at(-1).revision)
  await page.evaluate(() => { (window as any).setOpen(false); (window as any).type("hello again") })
  await page.waitForFunction(() => (window as any).saves.at(-1).draft?.body === "hello again", null, { timeout: 5000 })
  assert.equal(await page.evaluate(() => (window as any).saves.at(-1).revision), revision + 1)

  await page.evaluate(() => { (window as any).setOpen(true); (window as any).refuse = true; (window as any).type("lost?") })
  await page.getByTestId("codevalanche-session-save-indicator").waitFor({ timeout: 5000 })
  await page.evaluate(() => { (window as any).refuse = false })
  await page.getByTestId("codevalanche-session-save-retry").click()
  await page.waitForFunction(() => (window as any).saves.at(-1).draft?.body === "lost?", null, { timeout: 5000 })
})

test("the shell itself does not listen to the draft", () => {
  const shell = readFileSync("app/studio/_components/CodevalancheStudioShell.tsx", "utf8")
  assert.doesNotMatch(shell, /useCodevalancheSession(?:SnapshotSource|Autosave)\(/)
  assert.equal(shell.match(/<>\{sessionAutosave\}/g)?.length, 2, "both returns hold it in the same place")
})
