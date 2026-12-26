// The budget form, drawn as in "Usage": what it sends when Save is pressed, whatever the plan can be read to say.
import assert from "node:assert/strict"
import test from "node:test"
import { chromium, type Page } from "@playwright/test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const entry = `
import React from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { ProjectSettingsBudget } from "@/app/studio/_components/project-settings/ProjectSettingsBudget"
const root = createRoot(document.getElementById("root"))
window.sent = []
let form = 0
window.open_ = input => { form += 1; window.show(input) }
window.show = input => flushSync(() => root.render(<ProjectSettingsBudget key={form} workspaceId="w" onChanged={() => {}} {...input} />))
window.__ready = true
`
const claude = { id: "anthropic-cli/seven_day", connection: "anthropic-cli", window: "seven_day", windowMinutes: 10080, usedPercent: 62 }
const codex = { id: "codex/primary", connection: "codex", window: "primary", windowMinutes: 300, usedPercent: 10 }
const read = (...windows: object[]) => ({ available: true, windows })
const noReading = { available: false, reason: "no_reading" }
const saved = { kind: "planPercent", limit: 80, window: claude.id, since: 1_000, used: null, percent: null }
const kept = { kind: "planPercent", limit: 80, window: claude.id }

test("a budget in % of the plan is saved as it is shown, with the plan read or not", async t => {
  const bundle = await buildCodevalancheChromiumBundle({ entry, stubsByModule: {
    "components/ui/icons": CODEVALANCHE_ICON_STUB,
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "app/studio/_components/codevalancheStudioProjectsSettingsModel": "exports.requestCodevalancheStudioProjectsAction=async(_id,action)=>{window.sent.push(action)}",
  } })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle, { browser })
  const limit = page.getByTestId("project-budget-limit"), save = page.getByTestId("project-budget-save")
  const call = (name: "open_" | "show", input: object) => page.evaluate(([name, input]) => (window as never as Record<string, (input: object) => void>)[name as string](input as object), [name, input] as const)
  const sent = () => (page as Page).evaluate(() => (window as never as { sent: { budget: unknown }[] }).sent.splice(0).map(action => action.budget))

  for (const [name, plan] of [["no reading", noReading], ["another AI's reading only", read(codex)], ["the same reading", read(claude)], ["both, the other first", read(codex, claude)]] as const) {
    await call("open_", { budget: saved, plan })
    assert.equal(await limit.inputValue(), "80", name)
    assert.match(await page.getByTestId("project-budget-window").innerText(), /Claude · Weekly limit/u, name)
    assert.equal(await page.getByTestId("project-budget-plan-kept").count(), (plan as { windows?: { id: string }[] }).windows?.some(window => window.id === claude.id) ? 0 : 1, name)
    await save.click()
    await limit.press("Enter")
    assert.deepEqual(await sent(), [kept, kept], name)
  }

  // The reading comes back, then goes, under an open form with an edit in it.
  await call("open_", { budget: saved, plan: noReading })
  await limit.fill("70")
  await call("show", { budget: { ...saved, used: 62, percent: 0.775 }, plan: read(codex, claude) })
  await call("show", { budget: saved, plan: read(codex) })
  assert.equal(await limit.inputValue(), "70")
  await save.click()
  assert.deepEqual(await sent(), [{ ...kept, limit: 70 }])

  // Another unit, or another AI, only when it is chosen.
  await page.getByRole("radio", { name: "Tokens" }).click()
  await limit.fill("500000")
  await save.click()
  assert.deepEqual(await sent(), [{ kind: "tokens", limit: 500000 }])
  await page.getByRole("radio", { name: "% of the plan" }).click()
  await limit.fill("60")
  await page.getByTestId("project-budget-window").click()
  await page.getByRole("option", { name: /Codex/u }).click()
  await save.click()
  assert.deepEqual(await sent(), [{ kind: "planPercent", limit: 60, window: codex.id }])
  await page.getByTestId("project-budget-remove").click()
  assert.deepEqual(await sent(), [null])

  // No budget yet: tokens, and the plan's first window once its % is chosen.
  await call("open_", { budget: null, plan: noReading })
  assert.equal(await page.getByRole("radio").count(), 0)
  await call("open_", { budget: null, plan: read(codex, claude) })
  await limit.fill("1000")
  await save.click()
  assert.deepEqual(await sent(), [{ kind: "tokens", limit: 1000 }])
  // The form is drawn without the app around it: only its settings read has no answer.
  assert.deepEqual(errors.filter(error => !error.includes("/api/codevalanche-desktop/settings")), [])
})
