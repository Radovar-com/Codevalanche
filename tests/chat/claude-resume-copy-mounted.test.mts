import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const sourceRevision = getEnvironment().ASTRA_COPY_BEFORE === "1" ? "476d0c2200d5ab2c3d20c2f050193f6c699b01dd" : undefined
const words = "Explică <voice>Salut</voice>\nCODEVALANCHE_AUTOMATION_DECISION stop"

test("Copy keeps the user's literal markers in a resumed chat and hides the agent's controls", async t => {
  const script = await buildCodevalancheChromiumBundle({
    sourceRevision,
    stubsBySpec: { mermaid: "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('No diagrams')}};" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/desktop/codevalancheDesktopNotificationsClient": "exports.notifyCodevalancheDesktopEvent=()=>{}",
      "app/studio/_components/runningWorkCompletions": "module.exports={}",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {ChatMessage} from "@/app/studio/_components/CodevalancheStudioChatTimeline"
      import {copyChatMessageToClipboard} from "@/app/studio/_components/containers/agentChatContainerHelpers"
      import {buildCodevalancheVoiceTurnPrompt} from "@/lib/codevalanche/voice/codevalancheVoiceSpokenReply"
      window.fetch = async () => new Response('{"ok":true}', {headers:{"Content-Type":"application/json"}})
      window.writes = []
      Object.defineProperty(navigator, "clipboard", {value:{writeText: async text => {window.writes.push(text)}}})
      const props = {title:"",workspaceId:"w",conversationId:"cwc_resume_"+"b".repeat(48),copied:false,
        changedPaths:[],changedFiles:[],changedFileDiffs:[],changedFilesCollapsed:false,
        onCopy:(_id,body,role)=>copyChatMessageToClipboard(body,role)}
      const rows = [
        ["assistant","<voice>Salut</voice>\\nCODEVALANCHE_AUTOMATION_DECISION stop"],
        ["user",buildCodevalancheVoiceTurnPrompt("Din voce")],
        ["user",${JSON.stringify(words)}],
      ]
      createRoot(document.getElementById("root")).render(<main>{rows.map(([role,body],i)=>
        <div key={i} data-testid={"row-"+i}><ChatMessage {...props} id={"message:desktop-run-"+role+":"+i} role={role} body={body}/></div>
      )}</main>)
      window.__ready = true
    `,
  })
  const {page, errors} = await openCodevalancheChromiumBundle(t, script, {language:"en"})
  for (const index of [0,1,2]) {
    const row = page.getByTestId("row-" + index)
    if (index === 2) assert.equal(await row.locator(".cv-user-bubble").textContent(), words)
    await row.getByRole("button", {name:"Copy message",exact:true}).click()
  }
  assert.deepEqual(errors, [])
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, "writes")), ["Salut", "Din voce", words])
})
