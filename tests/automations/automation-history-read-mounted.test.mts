import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const entry = `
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
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  // Every history read waits here until the test answers it.
  window.reads = []
  window.fetch = url => String(url).includes("/automations/runs")
    ? new Promise(resolve => window.reads.push({ id: new URL(url, location.href).searchParams.get("automationId"), answer: (body, status) => resolve(json(body, status)) }))
    : Promise.resolve(json({ ok: true, items: [item("First"), item("Second")], models: [] }))
  window.run = id => ({ runId: id, automationId: id, startedAt: "2026-12-01T10:00:00.000Z", outcome: "success", triggerFired: "manual", mode: "local", changedPaths: [], findings: [], summary: "Ran " + id })
  document.body.insertAdjacentHTML("beforeend", '<div id="codevalanche-studio-board-slot"></div>')
  const workspace = { id: "w", name: "Project", rootDir: "/w", slug: "project", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }
  createRoot(document.getElementById("root")).render(<TooltipProvider>
    <CodevalancheStudioAutomationsBoard workspaces={[workspace]} selectedWorkspaceId="w" onClose={() => {}} /></TooltipProvider>)
  window.__ready = true
`

type Read = { id: string; answer(body: unknown, status?: number): void }
type Page = { reads: Read[]; run(id: string): unknown }

test("an automation's page tells loading, empty and failed runs apart", async t => {
  const script = await buildCodevalancheChromiumBundle({ entry, stubsByModule: {} })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { origin: "https://automation-history.test" })
  page.setDefaultTimeout(6000)
  const open = (name: string) => page.getByRole("button", { name, exact: true }).click()
  const back = () => page.getByTestId("board-back").click()
  const failure = page.getByTestId("automation-history-error"), empty = page.getByText(/^Nothing yet\./u)
  const answer = async (id: string, kind: "run" | "none" | "error" | "partial") => {
    await page.waitForFunction(id => (window as unknown as Page).reads.some(read => read.id === id), id)
    await page.evaluate(([id, kind]) => {
      const own = window as unknown as Page
      const reads = own.reads.filter(read => read.id === id)
      own.reads = own.reads.filter(read => read.id !== id)
      for (const read of reads) kind === "error" ? read.answer({ ok: false, error: "ledger_unavailable" }, 500)
        : read.answer({ ok: true, runs: kind === "run" ? [own.run(id!)] : kind === "partial" ? [own.run(id!), null] : [], occurrences: [] })
    }, [id, kind])
  }

  await open("First")
  await page.getByTestId("automation-history-loading").waitFor({ state: "attached" })
  assert.equal(await empty.count(), 0, "nothing is said to be empty before the answer")
  await answer("First", "error")
  await failure.waitFor()
  assert.match(await failure.innerText(), /Could not load this automation's history\./u)
  assert.equal(await empty.count(), 0, "a failure is not an empty history")

  // One run of the reply cannot be read: the others show, and the history does not pass for whole.
  await failure.getByRole("button", { name: "Retry" }).click()
  await answer("First", "partial")
  await page.getByText("Ran First").waitFor()
  assert.equal(await failure.count(), 1)

  await failure.getByRole("button", { name: "Retry" }).click()
  await answer("First", "run")
  await failure.waitFor({ state: "detached" })
  await page.getByText("Ran First").waitFor()
  assert.equal(await failure.count(), 0)

  await back()
  assert.equal(await page.getByText("Ran First").count(), 0)

  // First again, then Second before First answered: First's late answer is not Second's.
  await open("First")
  await back()
  await open("Second")
  await answer("First", "run")
  await answer("Second", "none")
  await empty.waitFor()
  assert.equal(await page.getByText("Ran First").count(), 0)
  assert.deepEqual(errors.filter(error => !error.includes("status of 500")), [])
})
