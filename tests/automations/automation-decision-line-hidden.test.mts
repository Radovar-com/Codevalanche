import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { projectAssistantMessageBodyForDisplay, readChatMessageCopyText } from "../../app/studio/_components/chatMessageMarkdown.ts"

const line = 'CODEVALANCHE_AUTOMATION_DECISION {"decision":"stop","reason":"All entries verified"}'
const answer = `Inventory checked.\n\n${line}\n`

test("the chat shows an automation's answer without the line only the scheduler reads", () => {
  assert.equal(projectAssistantMessageBodyForDisplay(answer), "Inventory checked.")
  assert.equal(readChatMessageCopyText(answer), "Inventory checked.")
  // While it is being written, no part of the line flashes on screen.
  for (const end of ["CODEVALANCHE_A", "CODEVALANCHE_AUTOMATION_DECISION", line.slice(0, -5)]) {
    assert.equal(projectAssistantMessageBodyForDisplay(`Inventory checked.\n${end}`, { streaming: true }), "Inventory checked.")
  }
  // Only a closing line of its own: words about it, and an answer that is nothing else, stay.
  for (const kept of [`${line}\nMore follows.`, `The run ends with ${line}`, line, "CODEVALANCHE_A"]) {
    assert.equal(projectAssistantMessageBodyForDisplay(kept), kept)
  }
})

test("the run history shows the decision in words, not as raw text", async t => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioAutomationList } from "./app/studio/_components/codevalancheStudioAutomationList"
      const run = { runId: "r", automationId: "fixture", startedAt: "2026-12-01T10:00:00Z", finishedAt: "2026-12-01T10:01:00Z",
        outcome: "success", triggerFired: "schedule", findings: [], changedPaths: [], summary: ${JSON.stringify(answer)},
        stopDecision: { decision: "stop", reason: "All entries verified" } }
      createRoot(document.getElementById("root")).render(<CodevalancheStudioAutomationList
        items={[{ automation: { id: "fixture", name: "Synthetic", modelId: "model", trigger: { type: "manual" },
          retryPolicy: { strategy: "none", maxAttempts: 1 }, revision: 1 }, running: false, runningRunId: null, lastRun: run }]}
        models={[]} expandedRunsFor="fixture" expandedRuns={[run]} nowMs={Date.now()} />)` },
    bundle: true, charset: "utf8", write: false, jsx: "automatic", format: "iife", define: { "process.env.NODE_ENV": '"production"' },
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ locale: "en-US" })
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  await page.getByText("Inventory checked.").first().waitFor({ timeout: 5000 })
  const text = await page.locator("#root").innerText()
  assert.match(text, /All entries verified/)
  assert.doesNotMatch(text, /CODEVALANCHE_AUTOMATION_DECISION/)
})
