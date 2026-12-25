import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("instructions pasted past the limit stay whole, are not saved, and say once how much is over", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB }, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {CodevalancheStudioProjectsMemory as Memory} from '@/app/studio/_components/CodevalancheStudioProjectsMemory';
    window.__saved=[];const nobody=()=>{};
    window.fetch=async(url,init)=>{if(init?.method==='POST'){window.__saved.push(JSON.parse(init.body).text);return Response.json({ok:true,view:null})}
      return Response.json({ok:true,view:{instructions:{text:'Write simply',revision:1,maxChars:12000},index:null,topics:[],limits:{fileBytes:262144,entries:200},location:undefined,cliContext:undefined}})};
    createRoot(document.getElementById('root')).render(<Memory workspaceId="w1" conversationId="c1" enabled onAuthorizationFailure={nobody}/>);window.__ready=true;` }), { viewport: { width: 800, height: 900 } })
  page.setDefaultTimeout(8_000)
  const box = page.getByLabel("Instructions", { exact: true }), save = page.getByRole("button", { name: "Save" })
  const paste = (text: string) => box.evaluate((node, pasted) => { (node as HTMLTextAreaElement).select(); document.execCommand("insertText", false, pasted) }, text)
  await box.waitFor()
  await paste(`${"a".repeat(12_334)}END.`)
  await page.getByTestId("projects-instructions-over").getByText("Over the limit by 338. Shorten the text to save it.").waitFor()
  assert.equal((await box.inputValue()).length, 12_338)
  assert.ok((await box.inputValue()).endsWith("END."))
  assert.equal(await page.getByTestId("projects-instructions-count").innerText(), "12338 / 12000")
  assert.equal(await save.count(), 0)

  const told = page.locator("[role=status]", { hasText: "Over the limit" })
  await told.waitFor({ state: "attached" })
  await page.evaluate(() => { const at = [...document.querySelectorAll("[role=status]")].find(node => node.textContent?.startsWith("Over"))!
    ;(window as any).__told = []; new MutationObserver(() => (window as any).__told.push(at.textContent)).observe(at, { childList: true, characterData: true, subtree: true }) })
  await box.focus()
  await page.keyboard.press("End")
  await page.keyboard.type("abc", { delay: 40 })
  await page.waitForFunction(() => (window as any).__told.length > 0)
  assert.deepEqual(await page.evaluate(() => (window as any).__told), ["Over the limit by 341. Shorten the text to save it."], "said once, when the typing rests")

  // Counted as the engine does: an emoji is two.
  await paste("😀".repeat(6_001))
  await page.getByTestId("projects-instructions-over").getByText("Over the limit by 2.").waitFor()
  assert.equal(await save.count(), 0)
  await paste("😀".repeat(6_000))
  await save.click()
  await page.waitForFunction(() => (window as any).__saved.length === 1)
  assert.equal(await page.evaluate(() => (window as any).__saved[0].length), 12_000)
  assert.equal(await page.getByTestId("projects-instructions-over").innerText(), "")
  assert.deepEqual(errors, [])
})
