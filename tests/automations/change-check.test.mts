import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { LANGUAGE_NAMES, textKeys, textsByLanguage } from "../helpers/localizedTexts.mts"
import { buildAutomationFormFromItem } from "../../app/studio/_components/codevalancheStudioAutomationFormState.ts"
import type { CodevalancheStudioAutomationListItem } from "../../app/studio/_components/codevalancheStudioAutomationsData.ts"

const AUTOMATION_CHANGE_KEYS = textKeys("studio.automation.changes.")
const AUTOMATION_CHANGE_MESSAGES = textsByLanguage("studio.automation.changes.")
const item = {
  automation: {
    id: "fixture", name: "Synthetic", modelId: "model", trigger: { type: "schedule", preset: "daily", time: "09:00" },
    retryPolicy: { strategy: "none", maxAttempts: 1 }, misfirePolicy: "skip", revision: 1, enabled: true,
    watch: { file: "README.md", pendingId: "private-version",
      result: { checkedAt: "2026-12-01T08:25:00Z", previousBytes: 127, bytes: 934 } },
  },
  running: false, lastRun: {
    runId: "private-version", automationId: "fixture", startedAt: "2026-12-01T10:00:00Z",
    outcome: "waiting_review", changeCheck: "changed", triggerFired: "schedule", findings: [], changedPaths: [],
  },
}

test("the change check is translated in every language", () => {
  assert.equal(Object.keys(AUTOMATION_CHANGE_MESSAGES).length, LANGUAGE_NAMES.length)
  for (const messages of Object.values(AUTOMATION_CHANGE_MESSAGES)) {
    for (const key of AUTOMATION_CHANGE_KEYS) assert.ok(messages[key]?.trim(), key)
  }
})

test("edit keeps the selected change check", () => {
  const form = buildAutomationFormFromItem(item as unknown as CodevalancheStudioAutomationListItem)
  assert.equal(form.watchFile, "README.md")
})

test("a local change asks once for a decision on the exact version, an unchanged file shows zero AI requests", async t => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(), loader: "tsx",
      contents: `
        import { createRoot } from "react-dom/client"
        import { CodevalancheStudioAutomationList } from "./app/studio/_components/codevalancheStudioAutomationList"
        import { cancelCodevalancheStudioAutomationRun, runCodevalancheStudioAutomationNow } from "./app/studio/_components/codevalancheStudioAutomationsData"
        const item = ${JSON.stringify(item)}
        const root = createRoot(document.getElementById("root"))
        globalThis.renderCase = pending => {
          if (pending === "stopped") {
            item.automation.watch.pendingId = null
            item.automation.watch.result = null
            item.automation.watch.resolution = "stopped"
          }
          if (!pending) {
            item.automation.watch.pendingId = null
            item.lastRun.changeCheck = "unchanged"
            item.lastRun.outcome = "no_findings"
          }
          root.render(<CodevalancheStudioAutomationList items={[item]} models={[]}
            onCancelRun={row => cancelCodevalancheStudioAutomationRun({
              automationId: row.automation.id, workspaceRoot:"C:/synthetic", workspaceId:"project", runId:row.automation.watch.pendingId
            })}
            onRunNow={(row, changeDecision) => runCodevalancheStudioAutomationNow({
              automationId: row.automation.id, workspaceRoot:"C:/synthetic", workspaceId:"project", changeDecision
            })}
            expandedRunsFor="fixture" expandedRuns={[item.lastRun]} nowMs={Date.now()} />)
        }
        renderCase(true)
      `,
    },
    bundle: true, charset: "utf8", write: false, jsx: "automatic", format: "iife",
    define: { "process.env.NODE_ENV": '"production"' },
  })
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ locale: "en-US" })
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.route("**/*", route => {
    const path = new URL(route.request().url()).pathname
    if (path === "/") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
    if (/\/automations\/fixture\/(run|cancel)$/.test(path)) return route.fulfill({ json: { ok: true } })
    return route.abort()
  })
  await page.goto("http://127.0.0.1/")
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  await page.getByTestId("automation-status-fixture").waitFor({ timeout: 5000 })
  assert.match(await page.locator("body").innerText(), /README\.md/)
  assert.doesNotMatch(await page.locator("body").innerText(), /private-version/)
  const result = page.getByTestId("change-result")
  assert.match(await result.innerText({ timeout: 3000 }), /127.*934/)
  assert.equal(await result.locator("time").getAttribute("datetime"), item.automation.watch.result.checkedAt)
  for (const allow of [false, true]) {
    const request = page.waitForRequest("**/automations/fixture/run", { timeout: 5000 })
    await page.getByTestId(allow ? "change-approve" : "change-decline").click({ timeout: 3000 })
    assert.deepEqual((await request).postDataJSON(), {
      workspaceId: "project", workspaceRoot: "C:/synthetic", changeDecision: { id: "private-version", allow },
    })
  }
  const stop = page.waitForRequest("**/automations/fixture/cancel", { timeout: 5000 })
  await page.getByTestId("change-stop").click({ timeout: 3000 })
  assert.deepEqual((await stop).postDataJSON(), {
    workspaceId: "project", workspaceRoot: "C:/synthetic", runId: "private-version",
  })
  await page.evaluate(() => (globalThis as any).renderCase("stopped"))
  await page.getByTestId("change-stop").waitFor({ state: "detached", timeout: 3000 })
  assert.equal(await result.count(), 0)
  assert.match(await page.locator("body").innerText(), /Stopped/)
  await page.evaluate(() => (globalThis as any).renderCase(false))
  await page.getByTestId("change-approve").waitFor({ state: "detached", timeout: 3000 })
  assert.match(await page.getByTestId("automation-status-fixture").innerText(), /0 AI requests/)
  assert.deepEqual(errors, [])
})
