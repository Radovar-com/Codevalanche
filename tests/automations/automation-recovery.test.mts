import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as messages } from "../helpers/localizedTexts.mts"

test("uncertain automation shows the same warning on its card and run without inviting a replay", async t => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(), loader: "tsx",
      contents: `
        import { createRoot } from "react-dom/client"
        import { CodevalancheStudioAutomationList } from "./app/studio/_components/codevalancheStudioAutomationList"
        const automation = {
          id: "fixture", name: "Synthetic", modelId: "model", trigger: { type: "manual" },
          retryPolicy: { strategy: "none", maxAttempts: 1 }, revision: 1,
        }
        const run = {
          runId: "active", automationId: "fixture", startedAt: "2026-12-01T10:00:00Z",
          outcome: "running", triggerFired: "manual", findings: [], changedPaths: [],
        }
        const root = createRoot(document.getElementById("root"))
        globalThis.renderFixture = (recoveryUnconfirmed, settled = false) => {
          const lastRun = settled ? { ...run, outcome: "failed", recoveryUnconfirmed } : null
          root.render(
          <CodevalancheStudioAutomationList
            items={[{ automation, running: !settled, runningRunId: settled ? null : run.runId,
              recoveryUnconfirmed: !settled && recoveryUnconfirmed, lastRun }]}
            models={[]} expandedRunsFor="fixture" expandedRuns={[lastRun ?? run]} nowMs={Date.now()} />
          )
        }
        renderFixture(true)
      `,
    },
    bundle: true, charset: "utf8", write: false, jsx: "automatic", format: "iife",
    define: { "process.env.NODE_ENV": '"production"' },
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ locale: "en-US" })
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.route("**/*", route => route.abort())
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  const card = page.getByTestId("automation-status-fixture")
  const history = page.getByTestId("automation-run-outcome-active")
  await card.waitFor({ timeout: 5000 }).catch(error => { throw new Error(errors.join(", ") || error.message) })
  assert.equal(await card.innerText(), messages["studio.services.unknown"])
  assert.equal(await history.innerText(), messages["studio.services.unknown"])
  assert.equal(await page.getByTestId("automation-run-now-fixture").count(), 0)
  assert.equal(await page.getByTestId("automation-retry-active").count(), 0)
  await page.evaluate(() => (globalThis as any).renderFixture(false))
  const running = messages["studio.remaining.automation.outcome.running"]
  await card.filter({ hasText: running }).waitFor({ timeout: 5000 })
  assert.equal(await history.innerText(), running)
  await page.evaluate(() => (globalThis as any).renderFixture(true, true))
  await card.filter({ hasText: messages["studio.services.unknown"] }).waitFor({ timeout: 5000 })
  assert.equal(await history.innerText(), messages["studio.services.unknown"])
  assert.equal(await page.getByTestId("automation-retry-latest-active").count(), 0)
  assert.deepEqual(errors, [])
})
