import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("an agent's window names each agent that changed the same files, until the app says it is settled", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "next/link": "const React=require('react');module.exports=React.forwardRef((p,ref)=>React.createElement('a',{...p,ref}))" },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext'
      import {CodevalancheStudioAgentBands as Bands} from '@/app/studio/_components/CodevalancheStudioAgentBands'
      const root=createRoot(document.getElementById('root'))
      const task={assignmentId:'a',assignmentRevision:1,conversationId:'worker',title:'Plata',state:'working'}
      window.show=(sharedFiles)=>root.render(<Context.Provider value={{workspaceId:'w',conversationId:'coord',refresh(){},openThread(){},overview:{tasks:[{...task,sharedFiles}]}}}>
        <Bands conversationId="worker"/><i data-testid="shown">{sharedFiles?.length??0}</i></Context.Provider>)
      window.show([{agentId:'b',title:'Coșul',files:['src/pay.rs']},{agentId:'c',title:'Factura',files:['a.rs','b.rs','c.rs','d.rs','e.rs']}])
      window.__ready=true`,
  })
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { browser, language: "ro", viewport: { width: 660, height: 400 } })
  page.setDefaultTimeout(5000)
  const lines = page.getByTestId("agent-shared-files")

  await page.getByTestId("shown").filter({ hasText: "2" }).waitFor()
  assert.deepEqual((await lines.allInnerTexts()).map(line => line.trim()), [
    "„Coșul” a schimbat aceleași fișiere: src/pay.rs",
    "„Factura” a schimbat aceleași fișiere: a.rs, b.rs, c.rs +2",
  ])
  assert.equal(await lines.nth(1).locator("[title]").getAttribute("title"), "a.rs\nb.rs\nc.rs\nd.rs\ne.rs")

  await page.evaluate(() => (window as any).show(undefined))
  await page.getByTestId("shown").filter({ hasText: "0" }).waitFor()
  assert.equal(await lines.count(), 0)
  assert.deepEqual(errors, [])
})
