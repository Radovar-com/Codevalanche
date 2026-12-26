import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

// What is on screen right after each piece of a streamed answer arrives, before React gets to any deferred work.
test("a short streamed answer is drawn as it arrives; a long one may wait, and never goes back", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/link": "const React=require('react');exports.__esModule=true;exports.default=props=>React.createElement('a',props);",
      mermaid: "exports.__esModule=true;exports.default={initialize(){},render:async()=>({svg:''})};",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioChangedFilesCard": "exports.isAssistantDocumentLink=()=>false;exports.extractAssistantLinkText=()=>'';",
      "app/studio/_components/codevalancheStudioLocalLinkOpen": "exports.openCodevalancheStudioLocalLink=()=>{};",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {flushSync} from "react-dom"
      import {AssistantMessageBody} from "@/app/studio/_components/CodevalancheStudioChatMessageBody"
      const root=createRoot(document.getElementById("root"))
      window.draw=body=>{
        flushSync(()=>root.render(<AssistantMessageBody messageId="m1" body={body} isStreaming workspaceId="shop" conversationId="chat-1" workspaceRoot={null} statusPresentation={{status:null}}/>))
        return document.getElementById("root").textContent
      }
      window.draw("")
      window.__ready=true
    `,
  }))
  const draw = (body: string) => page.evaluate(body => (window as any).draw(body) as string, body)
  const settled = (end: string) => page.waitForFunction(end => document.getElementById("root")!.textContent!.trimEnd().endsWith(end), end)

  assert.match(await draw("The first"), /The first/u)
  assert.match(await draw("The first words"), /The first words/u)

  const long = `The first words ${"and more ".repeat(400)}`
  assert.match(await draw(`${long}one`), /one\s*$/u, "the piece that makes it long is drawn too")
  await settled("one")
  const waiting = await draw(`${long}one two`)
  assert.match(waiting, /^\s*The first words and more/u, "a long answer keeps what it already showed")
  assert.doesNotMatch(waiting, /two\s*$/u, "and its next piece waits its turn")
  await settled("one two")
})
