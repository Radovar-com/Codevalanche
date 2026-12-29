import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as EN } from "../helpers/localizedTexts.mts"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Exercise the two actual queue positions in the transcript. The fixture
// acknowledges queue commands locally, without a running agent or account.
test("a reserved queue editor keeps its correction when the active turn finishes", async t => {
  const content = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/dynamic": "exports.__esModule=true;exports.default=()=>()=>null;",
      "next/link": "exports.__esModule=true;exports.default=()=>null;",
      "next/navigation": "exports.useRouter=()=>({});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();",
      "mermaid": "exports.__esModule=true;exports.default={};",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/codevalanche/session/useCodevalancheSession": "exports.useCodevalancheSessionSelector=()=>false;",
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioChatTranscriptView as Transcript } from "@/app/studio/_components/CodevalancheStudioChatTranscriptView"
      import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
      import { WaitingMessageActions } from "@/app/studio/_components/WaitingMessageActions"
      import { projectQueueSnapshotToRunPrompts } from "@/app/studio/_components/containers/agentChatQueueClientModel"
      const commands = globalThis.commands = []
      const row = { rowId:"pqr_one", revision:1, payload:{id:"one",body:"original",attachments:[],modelId:"model"} }
      function App(){
        const [running, setRunning] = React.useState(true)
        const chatInputRef = React.useRef(null), chatScrollRef = React.useRef(null)
        const studioTranslator = useCodevalancheStudioLocalization().translator
        const [head, setHead] = React.useState(row)
        const change = async command => {
          commands.push(command)
          setHead({...head, revision:head.revision+1, editing:command.kind==="begin_edit",
            payload:{...head.payload,body:command.payload??head.payload.body}})
          return true
        }
        const queuedPrompts = projectQueueSnapshotToRunPrompts({workspaceId:"w",conversationId:"a",sequence:head.revision,
          queueGeneration:"pqg_0",rows:[head],claims:[],steering:[]})
        const input = { chatInputRef, chatScrollRef,
          selectedWorkspace:{id:"w"}, conversationId:"a", queuedPrompts, isRunningAgent:running, runningStatusLabel:"Working",
          renderWaitingMessageActions: item => React.createElement(WaitingMessageActions, {
            key: JSON.stringify(["w:a","epoch",item.queueRowId]),row:item,change,warn:()=>{throw Error("refused")},
          }),
        }
        return React.createElement(React.Fragment,null,
          React.createElement("button",{onClick:()=>setRunning(false)},running?"Finish":"Finished"),
          React.createElement(Transcript, {
            input, studioTranslator, chatTranscriptSurfaceId:"chat", collapsedConversationTurns:[], conversationEntries:[],
            deferredTranscriptSize:0, hasVisibleThreadContent:true, renderedConversationTurns:[],
            visibleConversationTurns:[], visibleLocalEntries:[], transcriptWindow:{window:{windowed:false}},
          }))
      }
      createRoot(document.getElementById("root")).render(React.createElement(App))
    `,
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", e => errors.push(e.stack ?? e.message))
  page.setDefaultTimeout(5000)
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content })
  const button = (name: string) => page.getByRole("button", { name, exact: true })
  const editor = page.getByRole("textbox", { name: EN["studio.midRun.edit"] })
  const commands = () => page.evaluate(() => Reflect.get(globalThis, "commands"))
  await button(EN["studio.midRun.edit"]).click().catch(error => {
    assert.deepEqual(errors, [])
    throw error
  })
  await editor.fill("corrected")
  assert.equal(await editor.inputValue(), "corrected")
  await button("Finish").click()
  await button("Finished").waitFor()
  assert.deepEqual(errors, [])
  const begin = { rowId: "pqr_one", expectedRowRevision: 1, kind: "begin_edit" }
  assert.deepEqual(await commands(), [begin])
  assert.equal(await editor.count(), 1, "the running-to-idle transition dropped the reserved editor")
  assert.equal(await editor.inputValue(), "corrected")
  await button(EN["studio.core.save"]).click()
  await editor.waitFor({ state: "detached" })
  assert.deepEqual(await commands(), [begin, { rowId: "pqr_one", expectedRowRevision: 2, kind: "save_edit", payload: "corrected" }])
  assert.deepEqual(errors, [])
})
