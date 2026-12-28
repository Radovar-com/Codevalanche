import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { mountU1a } from "../_helpers/n10U1aMount.mts"

const question = "What changed for hikers in this release?\nPlease use simple language.\nFocus on the new map.\nHow does it work offline?\nKeep this last line."
const reply = "The map works offline. It is saved on the first visit."
const stubs = { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB }

test("the project message approval keeps three lines and expands in the existing question card", async t => {
  const requestId = "a".repeat(64)
  const card = { requestId, question, recommended: 0, state: "open", atMs: Date.now(),
    projectMessage: { project: "Hiking", message: question }, options: ["Allow once","Always allow","Deny"].map(label => ({ label, consequence: "" })) }
  const { page, errors } = await mountU1a(t, { tasks: [], stubs, overview: { ownerQuestions: [card] } })
  const shown = page.locator(`[data-decision-key="coordinator_question:${requestId}"]`)
  await shown.waitFor({ timeout: 5000 })
  assert.equal(await shown.getByRole("button", { name: "Show all" }).count(), 1)
  const text = shown.locator('[data-slot="clamped-message"]')
  assert.ok(await text.evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight <= 3 * parseFloat(getComputedStyle(el).lineHeight) + 1))
  await shown.getByRole("button", { name: "Show all" }).click()
  assert.equal(await text.innerText(), question)
  assert.equal(await shown.getByRole("radio").count(), 3)
  assert.deepEqual(errors, [])
})

test("one event contains both messages, the recipient sees the question before the answer and the receipt afterwards", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: stubs,
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioCoordinatorContext as Context} from "@/app/studio/_components/codevalancheStudioCoordinatorContext"
      import {useCodevalancheStudioFromCoordinatorRow as useRow} from "@/app/studio/_components/CodevalancheStudioFromCoordinator"
      import {CodevalancheStudioAnswerSources as Sources} from "@/app/studio/_components/CodevalancheStudioAnswerSources"
      window.fetch=async()=>Response.json({ok:true})
      const question=${JSON.stringify(question)}, reply=${JSON.stringify(reply)}
      const source=(title,projectMessage)=>({agentId:null,conversationId:null,title,atMs:Date.now(),event:"project_message",projectMessage})
      const ask=source("Hiking",{kind:"asked",message:question,answers:[reply]})
      const received=source("Site",{kind:"from",message:question})
      const sent=source("Site",{kind:"sent"})
      function Row({run,chat}) {
        const parts=useRow({role:"user",conversationId:chat,runId:run,body:""})
        return <>{parts?.replace}{parts?.after}</>
      }
      function Thread({name,run,sources,answer,chat="coord"}) {
        const overview={tasks:[],answerSources:[{runId:run,sources}]}
        return <Context.Provider value={{workspaceId:"shop",conversationId:"coord",overview}}>
          <section data-testid={name} className="grid gap-3 p-4 min-w-0">
            <Row run={run} chat={chat}/>
            <div data-testid="ordinary">{answer}</div>
            {chat==="coord"&&<Sources runId={run}/>}
          </section></Context.Provider>
      }
      createRoot(document.getElementById("root")).render(<>
        <Thread name="asking" run="run_owner" sources={[ask]} answer="The website now mentions offline maps."/>
        <Thread name="receiving" run="run_missions_1" sources={[received,sent]} answer={reply}/>
        <Thread name="wrong-chat" chat="other" run="run_owner" sources={[ask]} answer=""/>
        <Thread name="not-sent" run="run_missions_2" sources={[received]} answer=""/>
      </>)
      window.__ready=true`,
  }, { viewport: { width: 360, height: 900 }, language: "en" })
  const asking = page.getByTestId("asking"), receiving = page.getByTestId("receiving")
  await asking.getByTestId("ordinary").waitFor({ timeout: 5_000 })
  assert.equal(await asking.locator('[data-slot="event-line"]').count(), 1)
  const button = asking.getByRole("button", { name: /Asked project Hiking/u })
  assert.equal(await button.getAttribute("aria-expanded"), "false")
  assert.equal(await asking.getByText(reply).count(), 0)
  await button.click()
  assert.ok((await asking.innerText()).includes(reply))
  assert.ok((await asking.innerText()).includes("Keep this last line."))
  await button.click()
  assert.equal(await asking.getByText(reply).count(), 0)
  const box = receiving.locator('[data-slot="from-box"]')
  assert.match(await box.innerText(), /From project Site/u)
  assert.equal(await box.locator("time").count(), 1)
  assert.ok(await box.locator('[data-slot="from-box-body"]').evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight <= 3 * parseFloat(getComputedStyle(el).lineHeight) + 1))
  await box.getByRole("button", { name: "Show all" }).click()
  assert.equal(await box.locator('[data-slot="from-box-body"]').innerText(), question)
  assert.match(await receiving.innerText(), /Keep this last line\.[\s\S]+The map works offline[\s\S]+Answer sent to project Site/u)
  assert.equal(await page.getByTestId("not-sent").getByText(/Answer sent/u).count(), 0)
  assert.equal(await page.getByTestId("wrong-chat").getByText(/Asked project/u).count(), 0)
  assert.equal(await page.getByTestId("answer-sources").count(), 0)
  assert.deepEqual(errors, [])
})
