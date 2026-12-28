import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type BoardFixture = { opened: string[]; pressSection(): void }

test("Automations: every project's cards together, a page for each, ideas and a form that chooses its project", async t => {
  const script = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react"
    import { createRoot } from "react-dom/client"
    import { automationReply as saved, automationRunReply as ran, automationRowReply as row } from "@/tests/_helpers/automationReplies"
    import { CodevalancheStudioAutomationsBoard } from "@/app/studio/_components/CodevalancheStudioAutomationsDialog"
    import { showCodevalancheStudioHomeBoard } from "@/app/studio/_components/codevalancheStudioHomeBoardsStore.ts"
    import { TooltipProvider } from "@/components/ui/tooltip"
    const at = "2026-01-01T00:00:00Z"
    const workspaces = ["North", "South"].map(id => ({ id, name: "Atlas " + id, slug: id.toLowerCase(), rootDir: "/" + id, createdAt: at, updatedAt: at }))
    const daily = { type: "schedule", preset: "weekdays", time: "09:00" }
    const lists = {
      North: [row(saved({ id: "a", name: "Daily review", instructions: "Read the changes.", modelId: "auto", enabled: true, trigger: daily, revision: 1 }), { nextRunAt: new Date(Date.now() + 3600000).toISOString() })],
      South: [row(saved({ id: "a", name: "Weekly notes", instructions: "Write the notes.", modelId: "auto", enabled: false, trigger: { type: "manual" }, revision: 1 }),
        { lastRun: ran({ automationId: "a", runId: "r", startedAt: at, outcome: "waiting_review", triggerFired: "manual" }) })],
    }
    const runs = [["r", "waiting_review", "Should I keep only one label?"], ["s", "success", "Three changes, nothing risky."]].map(([runId, outcome, summary]) =>
      ran({ automationId: "a", runId, startedAt: at, outcome, summary, triggerFired: "manual", conversationId: "c-" + runId }))
    window.opened = []
    window.fetch = async url => {
      const { pathname, searchParams } = new URL(url, location.href)
      return Response.json({ ok: true, items: pathname.endsWith("/automations") ? lists[searchParams.get("workspaceId")] : [], models: [], runs: pathname.endsWith("/runs") ? runs : [], occurrences: [] })
    }
    window.pressSection = () => showCodevalancheStudioHomeBoard("automations")
    document.body.insertAdjacentHTML("beforeend", '<div id="codevalanche-studio-board-slot"></div>')
    createRoot(document.getElementById("root")).render(<TooltipProvider>
      <CodevalancheStudioAutomationsBoard workspaces={workspaces} selectedWorkspaceId="North" onClose={() => {}} onOpenProject={id => window.opened.push(id)} />
    </TooltipProvider>)
    window.__ready = true
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: { width: 1400, height: 900 }, theme: "light", language: "en",
  })
  page.setDefaultTimeout(6000)
  const shot = async (n: number) => { if (shotsFolder) await page.screenshot({ path: `${shotsFolder}/automation-board-${n}.png`, animations: "disabled" }) }
  const cards = page.getByTestId("automation-card")
  const names = () => cards.evaluateAll(all => all.map(card => card.getAttribute("aria-label")))
  const chip = (name: string) => page.getByRole("radio", { name, exact: true }).or(page.getByRole("button", { name, exact: true })).first().click()

  await cards.nth(1).waitFor()
  await shot(1)
  assert.deepEqual(await names(), ["Daily review", "Weekly notes"])
  assert.match(await cards.nth(1).innerText(), /Atlas South/u)
  await chip("Paused")
  await cards.nth(1).waitFor({ state: "detached" })
  assert.deepEqual(await names(), ["Weekly notes"])
  assert.equal(await page.getByTestId("automation-ideas").count(), 0, "ideas stay out of a filtered list")
  await chip("Waiting for you")
  assert.deepEqual(await names(), ["Weekly notes"])
  await chip("On")
  await page.getByRole("button", { name: "Daily review", exact: true }).waitFor()
  assert.deepEqual(await names(), ["Daily review"])
  await chip("All")
  await cards.nth(1).waitFor()

  await cards.nth(1).click()
  await page.getByRole("heading", { name: "Weekly notes" }).waitFor()
  await page.getByText("Three changes, nothing risky.").waitFor()
  assert.match(await page.locator(".cv-board-head").innerText(), /Manual/u, "the page says when it runs in the place of the section's line")
  await shot(2)
  await page.getByTestId("automation-open-project").click()
  assert.deepEqual(await page.evaluate(() => (window as unknown as BoardFixture).opened), ["South"])
  await page.getByTestId("automation-edit").click()
  await page.getByTestId("automation-preview").waitFor()
  await shot(3)
  assert.equal(await page.getByRole("combobox", { name: "Runs in" }).count(), 0, "an automation cannot move to another project")
  await page.evaluate(() => (window as unknown as BoardFixture).pressSection())
  assert.equal(await page.getByTestId("automation-preview").count(), 1, "a press on the section keeps the draft")
  await page.getByTestId("board-back").click()
  await page.getByTestId("automation-page").waitFor()
  await page.evaluate(() => (window as unknown as BoardFixture).pressSection())
  await cards.nth(1).waitFor()

  await page.getByRole("button", { name: "What changed this week", exact: true }).or(page.getByTestId("automation-idea").first()).first().click()
  const project = page.getByRole("combobox", { name: "Runs in" })
  assert.match(await project.innerText(), /Atlas North/u)
  await project.click()
  await page.getByRole("option", { name: "Atlas South" }).click()
  assert.match(await page.getByTestId("automation-preview").innerText(), /Atlas South/u)
  assert.notEqual(await page.getByRole("textbox", { name: "Name" }).inputValue(), "", "an idea fills the form")
  await shot(4)
  assert.deepEqual(errors, [])
})
