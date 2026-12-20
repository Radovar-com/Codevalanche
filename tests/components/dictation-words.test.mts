import test from "node:test"
import assert from "node:assert/strict"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("dictation uses explicit local corrections, prefers project overrides, preserves other users and never chains replacements", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {DictationWordsDialog} from "@/app/studio/_components/DictationWordsDialog"
      import {correctDictation, dictionaryScope, updateWord} from "@/app/studio/_components/dictationWords"
      const scope=(p,u="maintainer")=>dictionaryScope({userId:u,tenantId:"one"},p)
      const active=scope("a")
      window.probe=()=>{
        updateWord(active.all, "Code Avalanche", "General")
        updateWord(active.all, "Codevalanche", "NoLoop")
        updateWord(active.all, "rad", "RAD")
        const say="CODE avalanche, rad. radical /rad https://rad.io my.rad Codevalanche"
        return [active,scope("b"),scope("a","other")].map(s=>correctDictation(say,s))
      }
      createRoot(document.getElementById("root")).render(<DictationWordsDialog scope={active} close={()=>{}}/>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  page.setDefaultTimeout(4000)
  await page.getByTestId("dictation-heard").fill("code avalanche")
  await page.getByTestId("dictation-written").fill("Codevalanche")
  await page.getByTestId("dictation-save").click()
  await page.getByText("code avalanche → Codevalanche").waitFor()
  await page.reload()
  await page.getByText("code avalanche → Codevalanche").waitFor()
  const answers = await page.evaluate("window.probe()")
  assert.deepEqual(answers, [
    "Codevalanche, RAD. radical /rad https://rad.io my.rad NoLoop",
    "General, RAD. radical /rad https://rad.io my.rad NoLoop",
    "CODE avalanche, rad. radical /rad https://rad.io my.rad Codevalanche",
  ])
  await page.locator("li button").last().click()
  assert.equal((await page.evaluate("window.probe()") as string[])[0], answers[1])
  await page.getByTestId("dictation-heard").fill("nume")
  await page.getByTestId("dictation-written").fill("/command")
  await page.getByTestId("dictation-save").click()
  await page.locator('[role="alert"]').waitFor()
  assert.deepEqual(errors, [])
})
