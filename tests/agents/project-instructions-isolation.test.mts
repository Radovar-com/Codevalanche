import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("an unsaved instruction belongs to a single project", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {CodevalancheStudioProjectsMemory as Memory} from "@/app/studio/_components/CodevalancheStudioProjectsMemory"
    const root=createRoot(document.getElementById("root"))
    window.messages=[]
    window.fetch=async (url,init) => {
      if(init?.method==="POST"){
        const body=JSON.parse(init.body)
        window.messages.push(body)
        return Response.json({ok:true,view:null})
      }
      return Response.json({ok:true,view:{instructions:{text:"Keep these notes.",revision:1,maxChars:12000},index:null,topics:[],limits:{fileBytes:262144,entries:200}}})
    }
    window.show=id=>root.render(<Memory workspaceId={id} conversationId="c1" enabled onAuthorizationFailure={()=>{}}/>)
    window.show("w1")
    window.__ready=true`
  }))
  page.setDefaultTimeout(2500)
  const box = page.getByLabel("Instructions", { exact: true })
  await box.waitFor()
  await box.fill("Unsaved in first workspace")
  await page.evaluate(() => (window as any).show("w2"))
  await page.waitForFunction(() => document.querySelector("textarea")?.value === "Keep these notes.")
  assert.deepEqual(await page.evaluate(() => (window as any).messages), [])
  assert.deepEqual(errors, [])
})
