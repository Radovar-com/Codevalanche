import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("prediction ignores partial output without rendering the editor, then uses the final result", async t => {
  const script = await buildCodevalancheChromiumBundle({
    // The textarea unconditionally calls this hook once per render.
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": `
        exports.useCodevalancheStudioLocalization = () => { window.renders++ }
        exports.translateCodevalancheStudio = key => key
      `,
      "lib/client-runtime/codevalancheRouteRequest": `
        exports.requestCodevalancheRoute = async (_url, init) => {
          window.requests.push(JSON.parse(init.body))
          return { ok: true, json: async () => ({ action: "commit" }) }
        }
      `,
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { flushSync } from "react-dom"
      import { CodevalancheStudioComposerTextarea } from "@/app/studio/_components/CodevalancheStudioComposerTextarea"
      import { buildComposerPredictionContext } from "@/app/studio/_components/composerPredictionContext"

      window.renders = window.reads = 0
      window.requests = []
      const root = createRoot(document.getElementById("root"))
      function Editor({ output, running, runId }) {
        const [draft, setDraft] = React.useState("")
        const inputRef = React.useRef(null)
        const handlersRef = React.useRef({
          onChangeAgentPrompt: setDraft, syncAgentPromptFromTextarea: el => setDraft(el.value),
          setSlashCommandTriggerFromTextarea() {}, handlePasteAttachment() {}, handleComposerKeyDown() {},
        })
        const predictionContext = buildComposerPredictionContext({
          selectedWorkspace: { id: "ws" }, conversationId: "chat", isRunningAgent: running,
          isSubmittingPrompt: false, chatModelPickerOpen: false, desktopAgentProjection: {
            runId, status: running ? "running" : "finished",
            get assistantMessage() { window.reads++; return output },
            changeSet: { applyStatus: "applied", changedPathCount: 1 },
          },
        }, false)
        return <CodevalancheStudioComposerTextarea inputRef={inputRef} value={draft} disabled={false}
          readOnlyReason={null} label="Draft" placeholder="Type" slashCommandMenuOpen={false}
          handlersRef={handlersRef} predictionContext={predictionContext} />
      }
      const draw = (output, running = true, runId = "run") => flushSync(() => root.render(<Editor output={output} running={running} runId={runId} />))
      draw("")
      window.stream = fragments => {
        let output = "", renders = window.renders, reads = window.reads
        for (const fragment of fragments) draw(output += fragment)
        return { renders: window.renders - renders, reads: window.reads - reads, requests: window.requests.length }
      }
      window.finish = () => draw("Tests: 1 failed", false)
      window.next = () => { draw("", true, "next"); draw("Tests: 8 passed, 0 failed", false, "next") }
    `,
  })
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CODEVALANCHE_TEST_CHROMIUM_EXE })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: script })
  const box = page.getByRole("textbox")
  const stream = (fragments: string[]) => page.evaluate(parts => (window as any).stream(parts), fragments)
  const plain = await stream(Array(120).fill("a normal fragment "))
  await box.fill("my draft")
  const mixed = await stream(Array.from({ length: 30 }, () => ["Tests: 8 passed, ", "0 failed", " (local)", "\n"]).flat())
  assert.equal(await box.inputValue(), "my draft")
  await box.fill("")
  await page.evaluate(() => (window as any).finish())
  assert.deepEqual(await page.evaluate(() => (window as any).requests), [], "typing disarms predictions for this turn")
  await page.evaluate(() => (window as any).next())
  await page.locator("[data-composer-prediction]").waitFor({ timeout: 3000 })
  assert.deepEqual(await page.evaluate(() => (window as any).requests), [{ tests: "passed", changed: true, failed: false }])
  await box.press("Tab")
  assert.equal(await box.inputValue(), "studio.prediction.commit")
  t.diagnostic(JSON.stringify({ plain, mixed }))
  assert.deepEqual(plain, { renders: 0, reads: 0, requests: 0 })
  assert.deepEqual(mixed, { renders: 0, reads: 0, requests: 0 })
})
