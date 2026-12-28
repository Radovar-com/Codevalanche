import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

type SaveFixture = { show(open: boolean): void; answer?: (status: number) => void; reads: number; most: number }

test("Automations: a save keeps its draft on screen until the answer, and Try again reads a few projects at a time", async t => {
  const script = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react"
    import { createRoot } from "react-dom/client"
    import { automationReply as saved, automationRowReply as row } from "@/tests/_helpers/automationReplies"
    import { CodevalancheStudioAutomationsBoard } from "@/app/studio/_components/CodevalancheStudioAutomationsDialog"
    import { TooltipProvider } from "@/components/ui/tooltip"
    const at = "2026-01-01T00:00:00Z"
    const workspaces = Array.from({ length: 9 }, (_, i) => ({ id: "w" + i, name: "Atlas " + i, slug: "w" + i, rootDir: "/w" + i, createdAt: at, updatedAt: at }))
    // A coordinator's automation keeps its own AI, so the form can be saved without choosing one.
    const automation = saved({ id: "atm_mission_" + "0".repeat(32), name: "First", trigger: { type: "manual" } })
    const health = { schedulerAlive: true, lastTickAt: new Date().toISOString(), lastTickError: { code: "failed", at: new Date().toISOString() }, lastTickFired: 0, lastTickSkipped: 0, runningCount: 0, runningRunIds: [], automationErrors: [], evidenceErrors: [] }
    window.reads = 0; window.most = 0
    let now = 0
    window.fetch = async (url, init) => {
      const { pathname, searchParams } = new URL(url, location.href)
      if (init?.method && init.method !== "GET") return new Promise(resolve => { window.answer = status =>
        (status === 200 && Object.assign(automation, JSON.parse(init.body)), resolve)(Response.json(status === 200 ? { ok: true, automation } : { ok: false, error: "automation_update_refused" }, { status })) })
      if (!pathname.endsWith("/automations")) return Response.json({ ok: true, models: [], runs: [], occurrences: [] })
      window.reads++; window.most = Math.max(window.most, ++now)
      await new Promise(resolve => setTimeout(resolve, 20))
      now--
      return Response.json({ ok: true, items: searchParams.get("workspaceId") === "w0" ? [row(automation)] : [], health })
    }
    document.body.insertAdjacentHTML("beforeend", '<div id="codevalanche-studio-board-slot"></div>')
    const root = createRoot(document.getElementById("root"))
    // Another section takes the page's place, as in the Studio.
    window.show = open => root.render(<TooltipProvider>
      {open ? <CodevalancheStudioAutomationsBoard workspaces={workspaces} selectedWorkspaceId="w0" onClose={() => {}} /> : <p>Another section</p>}</TooltipProvider>)
    window.show(true)
    window.__ready = true
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { origin: "https://automation-save.test" })
  page.setDefaultTimeout(6000)
  const read = () => page.evaluate(() => { const { reads, most } = window as unknown as SaveFixture; return { reads, most } })
  await page.waitForFunction(() => (window as unknown as SaveFixture).reads === 9)
  await page.getByTestId("automations-problem").getByRole("button").click()
  await page.waitForFunction(() => (window as unknown as SaveFixture).reads === 18)
  assert.deepEqual(await read(), { reads: 18, most: 4 })

  await page.getByRole("button", { name: "First", exact: true }).click()
  await page.getByTestId("automation-edit").click()
  const name = page.getByRole("textbox", { name: "Name" })
  await name.fill("Words worth keeping")
  const answer = async (status: number) => {
    await page.waitForFunction(() => Boolean((window as unknown as SaveFixture).answer))
    await page.getByTestId("board-back").click()
    await page.getByTestId("board-back-home").click()
    assert.equal(await name.inputValue(), "Words worth keeping", "the draft waits for the answer")
    await page.evaluate(status => { const own = window as unknown as SaveFixture; own.answer!(status); own.answer = undefined }, status)
  }
  const save = page.getByRole("button", { name: "Save changes" })
  await save.click()
  await answer(409)
  await page.getByTestId("codevalanche-automation-form-status").getByTestId("automation-error-message").waitFor()
  assert.equal(await name.inputValue(), "Words worth keeping")
  await save.click()
  await answer(200)
  await page.getByTestId("automation-page").waitFor()

  // An engine that never answers: after half a minute the way back works, and the words wait for the answer.
  await page.getByTestId("automation-edit").click()
  await name.fill("Words worth keeping")
  await save.click()
  await page.waitForFunction(() => Boolean((window as unknown as SaveFixture).answer))
  await page.getByTestId("board-back").click()
  assert.equal(await name.count(), 1)
  await page.evaluate(() => { const now = performance.now.bind(performance); performance.now = () => now() + 30_000 })
  await page.getByTestId("board-back").click()
  await page.getByTestId("automation-edit").click()
  assert.equal(await name.inputValue(), "Words worth keeping", "the draft set aside comes back")
  await page.getByTestId("board-back").click()
  await page.getByTestId("automation-page").waitFor()
  await page.evaluate(() => { const own = window as unknown as SaveFixture; own.answer!(409); own.answer = undefined })
  await page.getByTestId("codevalanche-automation-form-status").getByTestId("automation-error-message").waitFor()
  assert.equal(await name.inputValue(), "Words worth keeping", "a late refusal brings the words back")
  await page.getByTestId("board-back").click()

  // The section is changed with a draft on screen, and again while it is being saved.
  const show = (open: boolean) => page.evaluate(open => (window as unknown as SaveFixture).show(open), open)
  const away = async (meanwhile: () => Promise<unknown>) => {
    await show(false)
    await page.getByText("Another section").waitFor()
    await meanwhile()
    await show(true)
  }
  const reply = async (status: number) => {
    await page.waitForFunction(() => Boolean((window as unknown as SaveFixture).answer))
    await page.evaluate(status => { const own = window as unknown as SaveFixture; own.answer!(status); own.answer = undefined }, status)
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  }
  await page.getByTestId("automation-edit").click()
  await name.fill("Kept while away")
  await away(async () => {})
  assert.equal(await name.inputValue(), "Kept while away")
  await save.click()
  await away(() => reply(409))
  assert.equal(await name.inputValue(), "Kept while away")
  await page.getByTestId("codevalanche-automation-form-status").getByTestId("automation-error-message").waitFor()
  await save.click()
  await away(async () => {})
  await reply(200)
  await page.getByRole("button", { name: "Kept while away", exact: true }).waitFor()
  assert.equal(await name.count(), 0, "a saved draft is gone")
  await page.getByRole("button", { name: "Kept while away", exact: true }).click()
  await page.getByTestId("automation-edit").click()
  await page.getByTestId("board-back").click()
  await away(async () => {})
  assert.equal(await name.count(), 0, "a draft left with the way back does not return")
  assert.deepEqual(errors.filter(error => !error.includes("status of 409")), [])
})
