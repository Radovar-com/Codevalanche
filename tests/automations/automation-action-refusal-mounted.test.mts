import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("a refused run says why, and its refusal is not repeated by another automation's delete question", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {},
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioAutomationsBoard } from "@/app/studio/_components/CodevalancheStudioAutomationsDialog"
      import { TooltipProvider } from "@/components/ui/tooltip"
      const item = name => ({ automation: { id: name, name, description: "", modelId: "model", trigger: { type: "manual" }, enabled: true,
        kind: "agent", slug: "demo", executionLocality: "local", runMode: "local", workspaceRoot: "/w", workspaceId: "w",
        connectionId: null, harnessId: null, reasoningEffort: null, nativePermission: null,
        createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", instructions: "Review",
        retryPolicy: { strategy: "none", maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 1000, retryCanceled: false },
        misfirePolicy: "skip", cooldown: { enabled: false, afterConsecutiveFailures: 3, cooldownMs: 60000 }, revision: 1 },
        scheduleLabel: "Manual", currentAttempt: 1, pendingRetry: null, cooldownUntil: null, cancelRequested: false, retryAttemptsExhausted: false,
        running: false, runningRunId: null, lastRun: null, nextRunAt: null })
      window.fetch = async (url, init) => {
        const run = String(url).endsWith("/run")
        const body = run ? { ok: false, error: "codevalanche_desktop_automation_delivery_conflict:active_lease_exists" }
          : { ok: true, items: [item("First"), item("Second")], runs: [], models: [], occurrences: [] }
        return new Response(JSON.stringify(body), { status: run ? 409 : 200, headers: { "content-type": "application/json" } })
      }
      document.body.insertAdjacentHTML("beforeend", '<div id="codevalanche-studio-board-slot"></div>')
      const workspace = { id: "w", name: "Project", rootDir: "/w", slug: "project", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }
      createRoot(document.getElementById("root")).render(<TooltipProvider>
        <CodevalancheStudioAutomationsBoard workspaces={[workspace]} selectedWorkspaceId="w" onClose={() => {}} /></TooltipProvider>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { origin: "https://automation-refusal.test" })
  page.setDefaultTimeout(6000)
  await page.getByRole("button", { name: "First", exact: true }).click()
  await page.getByRole("button", { name: "Run now" }).click()
  const refusal = page.getByText("Another automation is running. Try again when it finishes.")
  await refusal.waitFor()
  await page.getByTestId("board-back").click()
  await page.getByRole("button", { name: "Second", exact: true }).click()
  assert.equal(await refusal.count(), 0, "a refusal stays with the automation it was given to")
  await page.getByRole("button", { name: "Delete" }).click()
  const question = page.getByTestId("delete-automation-confirm-dialog")
  await question.waitFor()
  assert.match(await question.innerText(), /Second/)
  assert.doesNotMatch(await question.innerText(), /Another automation/)
  assert.deepEqual(errors, [])
})
