import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const entry = `
  import React from "react"
  import { createRoot } from "react-dom/client"
  import { CodevalancheStudioAutomationsBoard } from "@/app/studio/_components/CodevalancheStudioAutomationsDialog"
  import { TooltipProvider } from "@/components/ui/tooltip"
  const automation = { id: "atm_mission_" + "0".repeat(32), name: "First", description: "", instructions: "Look.", modelId: "", trigger: { type: "manual" }, enabled: true, revision: 1,
    kind: "agent", slug: "demo", executionLocality: "local", runMode: "local", workspaceRoot: "/w", workspaceId: "w",
    connectionId: null, harnessId: null, reasoningEffort: null, nativePermission: null,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    misfirePolicy: "run_once",
    retryPolicy: { strategy: "exponential", maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 90000, retryCanceled: false },
    cooldown: { enabled: true, afterConsecutiveFailures: 3, cooldownMs: 100000 } }
  window.patches = []
  window.fetch = async (url, init) => {
    if (init?.method && init.method !== "GET") window.patches.push(JSON.parse(init.body))
    const item = { automation, scheduleLabel: "Manual", currentAttempt: 1, pendingRetry: null, cooldownUntil: null, cancelRequested: false, retryAttemptsExhausted: false,
      running: false, runningRunId: null, lastRun: null, nextRunAt: null }
    return new Response(JSON.stringify({ ok: true, items: [item], automation, runs: [], models: [], occurrences: [] }), { headers: { "content-type": "application/json" } })
  }
  document.body.insertAdjacentHTML("beforeend", '<div id="codevalanche-studio-board-slot"></div>')
  const workspace = { id: "w", name: "Project", rootDir: "/w", slug: "project", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }
  createRoot(document.getElementById("root")).render(<TooltipProvider>
    <CodevalancheStudioAutomationsBoard workspaces={[workspace]} selectedWorkspaceId="w" onClose={() => {}} /></TooltipProvider>)
  window.__ready = true
`

test("an edit changes only the retry and cooldown times that were edited", async t => {
  const script = await buildCodevalancheChromiumBundle({ entry, stubsByModule: {} })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { origin: "https://automation-timing.test" })
  page.setDefaultTimeout(6000)
  const field = (name: string) => page.getByRole("spinbutton", { name })
  const save = async (edit: () => Promise<void>) => {
    await page.getByRole("button", { name: "Edit" }).click()
    await edit()
    await page.getByRole("button", { name: /^Save/u }).click()
    await page.getByRole("button", { name: "Edit" }).waitFor()
    const [sent] = await page.evaluate(() => (window as unknown as { patches: Record<string, any>[] }).patches.splice(0))
    return (sent.patch ?? sent) as Record<string, any>
  }

  await page.getByRole("button", { name: "First", exact: true }).click()
  const renamed = await save(() => page.getByRole("textbox", { name: "Name" }).fill("Second"))
  assert.equal(renamed.name, "Second")
  assert.deepEqual([renamed.retryPolicy, renamed.cooldown], [undefined, undefined])

  // One field edited: its neighbours keep the exact time they had, 1 s and 90 s.
  const attempts = await save(() => field("Attempts (first run included)").fill("6"))
  assert.deepEqual(attempts.retryPolicy, { strategy: "exponential", maxAttempts: 6, baseDelayMs: 1000, maxDelayMs: 90000, retryCanceled: false })
  assert.equal(attempts.cooldown, undefined)

  // One minute chosen on purpose is one minute.
  const delay = await save(async () => {
    assert.equal(await field("First delay (min)").inputValue(), "0.02")
    await field("First delay (min)").fill("1")
  })
  assert.equal(delay.retryPolicy.baseDelayMs, 60_000)
  assert.deepEqual(errors, [])
})
