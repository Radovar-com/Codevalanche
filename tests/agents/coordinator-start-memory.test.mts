import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// F08 (23 Dec 2026): what an agent received at its start. What is missing is listed; a model is asked for until its provider names it.

const part = (kind: string, more: object = {}) => ({ kind, version: "v", bytes: 1204, limit: null, included: 1, total: 1, cut: false, omitted: [], ...more })
const got = { text: "Owner's rules, newest first:\n- Never push on Friday", atMs: 1, bytes: 60, older: ["instructions"],
  parts: [part("instructions"), part("rules", { included: 3, total: 40, omitted: ["Ask before spending"] }), part("index", { included: 1, total: 3, withheld: 2, withheldShown: ["The API page moved"] }), part("log", { cut: true })],
  model: { requested: "small", source: "project", effort: "high", confirmed: null }, folders: ["C:/shared"], permission: "auto", readOnly: true }
const next = { text: "Same text", bytes: 9, parts: [part("rules", { cut: true })], earlier: [{ agentId: "a", conversationId: "chat-a", title: "Fix login" }, { agentId: "b", conversationId: "chat-b", title: "Import data", known: false }], documents: ["lessons.md"] }
// From a version of the app that kept the text without its account and without whose choice the model was.
const unsure = { text: "Kept text", parts: null, older: null, model: { requested: "small", source: null, effort: "low", confirmed: null } }

test("an agent's start and the next one's, with what is missing", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioStartMemory as Start} from '@/app/studio/_components/CodevalancheStudioStartMemory';
      window.__urls=[];window.__fail=true;
      window.fetch=async url=>{window.__urls.push(String(url));if(window.__fail)return Response.json({ok:false},{status:503});
        return Response.json({ok:true,view:String(url).includes('assignmentId=unsure')?${JSON.stringify(unsure)}:String(url).includes('assignmentId=a')?${JSON.stringify(got)}:String(url).includes('assignmentId=old')?{text:null,parts:null,older:[],model:{requested:null,source:'coordinator',effort:null,confirmed:'big-1'}}:${JSON.stringify(next)}})};
      createRoot(document.getElementById('root')).render(<>{['a','old','unsure',undefined].map(id=><section key={String(id)} data-row={String(id)}><Start workspaceId="w1" assignmentId={id}/></section>)}</>);window.__ready=true;
    `,
  }), { viewport: { width: 700, height: 900 } })
  page.setDefaultTimeout(8_000)
  const dialog = page.getByTestId("start-memory-dialog")
  const open = (id: string) => page.locator(`[data-row="${id}"]`).getByTestId("start-memory").click()
  assert.equal((await page.evaluate(() => (window as any).__urls)).length, 0, "nothing is read until it is asked for")

  await open("a")
  await dialog.getByRole("alert").waitFor()
  await page.evaluate(() => { (window as any).__fail = false })
  await dialog.getByRole("button", { name: "Try again" }).click()
  await page.getByTestId("start-memory-text").waitFor()
  const text = await dialog.innerText()
  assert.match(text, /You have changed this since: Your instructions/)
  assert.match(text, /3 of 40, 1,204 bytes/)
  assert.match(text, /Did not fit: 37[\s\S]*Ask before spending/)
  assert.match(text, /Kept with the Coordinator: 2[\s\S]*The API page moved/)
  assert.doesNotMatch(text, /Did not fit: 2/, "what never goes to an agent is not said not to fit")
  assert.match(text, /1 of 1, 1,204 bytes · version v/)
  assert.match(text, /Long lines were shortened/)
  assert.match(text, /High · from the project settings/)
  assert.match(text, /The provider has not said/)
  assert.match(text, /can read files, not change them/)
  assert.match(text, /Never push on Friday/)
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
  // Back where it was opened, once the closing motion ends.
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "start-memory")

  await open("old")
  await dialog.getByText(/Nothing is recorded/).waitFor()
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })

  await open("unsure")
  await dialog.getByText(/does not know which version/).waitFor()
  assert.match(await dialog.innerText(), /· Low\n/, "no source is guessed")
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })

  await open("undefined")
  await dialog.getByText(/Working now with an earlier version: Fix login/).waitFor()
  assert.match(await dialog.innerText(), /Nothing is sent now[\s\S]*too long to reach an agent whole, so no agent starts/)
  assert.match(await dialog.innerText(), /version not known: Import data[\s\S]*Documents only the Coordinator reads\s*lessons\.md/)
  assert.deepEqual(errors, [])
})
