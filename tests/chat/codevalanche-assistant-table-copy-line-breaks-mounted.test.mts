import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The real answer renderer and its table. Only the clipboard is replaced.
test("copying a table keeps the lines of a cell apart", async t => {
  const body = "| Item | Price |\n| --- | --- |\n| Tea<br>Milk | 10<br>20 |\n| Bread | 30 |\n| a\\\\\\|b | C:\\tea |"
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
      import {AssistantMessageBody} from "@/app/studio/_components/CodevalancheStudioChatMessageBody"
      window.copied=[]
      window.ClipboardItem=class{constructor(items){this.items=items}}
      Object.defineProperty(navigator,"clipboard",{configurable:true,value:{write:async([item])=>{
        window.copied.push({plain:await item.items["text/plain"].text(),html:await item.items["text/html"].text()})}}})
      createRoot(document.getElementById("root")).render(<AssistantMessageBody messageId="m1" body={${JSON.stringify(body)}} workspaceId="shop" conversationId="chat-1" workspaceRoot={null} statusPresentation={{status:null}}/>)
      window.__ready=true
    `,
  }))
  await page.locator("td br").first().waitFor({ state: "attached" })
  await page.getByRole("button", { name: "Copy table" }).click({ force: true })
  await page.waitForFunction(() => (window as any).copied.length === 1)
  const { plain, html } = await page.evaluate(() => (window as any).copied[0])
  assert.equal(plain, "| Item | Price |\n| --- | --- |\n| Tea Milk | 10 20 |\n| Bread | 30 |\n| a\\\\\\|b | C:\\tea |", "a backslash before | does not free it")
  assert.match(html, /<td>Tea Milk<\/td><td>10 20<\/td>/u)
  assert.equal(await page.locator("td br").count(), 2, "the table on screen keeps its line breaks")
})
