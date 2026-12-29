import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import {readFile} from "node:fs/promises"
import {createRequire} from "node:module"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Copy table exports one value per formula, including a plain numeric quantity, for text and document paste", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec:{
      "next/link":"const React=require('react');exports.__esModule=true;exports.default=props=>React.createElement('a',props);",
      mermaid:"exports.__esModule=true;exports.default={initialize(){},render:async()=>({svg:''})};",
    },
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioChangedFilesCard":"exports.isAssistantDocumentLink=()=>false;exports.extractAssistantLinkText=()=>''",
      "app/studio/_components/codevalancheStudioLocalLinkOpen":"exports.openCodevalancheStudioLocalLink=()=>{}",
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {AssistantMessageBody} from "@/app/studio/_components/CodevalancheStudioChatMessageBody"
      const body=["Shipping plan", "", "| Group | Quantity | Estimate |", "| --- | --- | --- |",
        "| Boxes | $12$ | $x^2$ units |", "| **Units** | 24 | $a$ and $b$ |"].join("\\n")
      window.ClipboardItem=class {constructor(items){this.items=items}}
      Object.defineProperty(navigator,"clipboard",{value:{async write([item]){
        const text=await item.items["text/plain"].text()
        const html=await item.items["text/html"].text()
        document.getElementById("paste").textContent=text
        window.payload={text,html}
      }}})
      createRoot(document.getElementById("root")).render(
        <main className="p-6"><AssistantMessageBody messageId="shipping" body={body} workspaceId="north"
          conversationId="chat" workspaceRoot={null} statusPresentation={{status:null}}/>
          <pre id="paste" className="mt-4 whitespace-pre-wrap" /></main>)
      window.__ready = true
    `,
  })
  // Dynamic CSS imports are stubbed by the component harness. Keep KaTeX layout offline.
  const katex = await readFile(createRequire(import.meta.url).resolve("katex/dist/katex.min.css"),"utf8")
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss()+"\n"+katex.replace(/@font-face\s*\{[^}]*\}/gu,""),
    viewport:{width:680,height:430},language:"en",theme:"light",
  })
  const shot=async(n:number)=>{
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/next-chat-formula-"+n+".png",animations:"disabled"})
  }
  const sources=page.locator('td .katex annotation[encoding="application/x-tex"]')
  await sources.nth(3).waitFor({state:"attached"})
  assert.deepEqual(await sources.allTextContents(),["12","x^2","a","b"])
  await shot(1)
  await page.getByRole("button",{name:"Copy table",exact:true}).press("Enter")
  await page.locator('.cv-agent-table-actions[data-copied="true"]').waitFor()
  await shot(2)
  const {text,html}=await page.evaluate(()=>(window as any).payload)
  t.diagnostic(JSON.stringify({text,html}))
  assert.deepEqual(errors,[])
  assert.deepEqual(await sources.allTextContents(),["12","x^2","a","b"])
  assert.deepEqual({text,html},{
    text:"| Group | Quantity | Estimate |\n| --- | --- | --- |\n| Boxes | 12 | x^2 units |\n| Units | 24 | a and b |",
    html:"<table><thead><tr><th>Group</th><th>Quantity</th><th>Estimate</th></tr></thead><tbody><tr><td>Boxes</td><td>12</td><td>x^2 units</td></tr><tr><td>Units</td><td>24</td><td>a and b</td></tr></tbody></table>",
  })
})
