// N32: a model its provider named is shown by its name also when the engine keeps the name without the provider in
// front, as the Claude program reports it. Control: with the provider in front it is named today.
import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("probe_n32: the confirmed model is named, not called unavailable", async t => {
  const { page } = await mountMotionRegression(t, {
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `import React from 'react';import{createRoot}from'react-dom/client';
      import{CodevalancheStudioStartMemory as Start}from'@/app/studio/_components/CodevalancheStudioStartMemory';
      window.fetch=async()=>Response.json({ok:true,view:{text:null,parts:null,older:[],model:{requested:'claude:claude-sonnet-5-5',source:'coordinator',effort:null,confirmed:'claude-sonnet-5-5'}}});
      createRoot(document.getElementById('root')).render(<Start workspaceId="w1" assignmentId="a"/>);window.__ready=true;`,
  }, { viewport: { width: 760, height: 700 }, theme: "light", direction: "ltr", language: "en" })
  await page.getByTestId("start-memory").click()
  const dialog = page.getByTestId("start-memory-dialog")
  await dialog.getByText("Confirmed", { exact: false }).first().waitFor()
  const words = await dialog.innerText(), [asked, confirmed] = words.split(/confirmed/i)
  assert.match(asked!, /Sonnet 5\.5/, "control: the model asked for is named")
  assert.match(confirmed!, /sonnet.5.5/i, "the provider named it")
})
