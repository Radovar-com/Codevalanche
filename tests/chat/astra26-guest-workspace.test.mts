import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

// Keep the real empty-shell -> MissingWorkspace -> providers wiring. Only observe
// the shell callbacks, without opening settings, connecting an AI or starting work.
const ENTRY = `
  import React from "react"
  import { createRoot } from "react-dom/client"
  import { flushSync } from "react-dom"
  import { CodevalancheStudioShellEmptyState } from "@/app/studio/_components/CodevalancheStudioShellEmptyState"

  const none = { state: "none", found: [] }
  const agent = { label: "Fixture agent", providerId: "codex", harnessId: "codex", cliId: "codex",
    detectedVersion: null, executablePath: null, state: "ready" }
  const ready = { state: "detected", selected: agent, candidates: [agent], found: [] }
  const calls = window.calls = []
  function record(kind, value) {
    calls.push([kind, value])
    document.querySelector("output").textContent = JSON.stringify(calls)
  }
  function Screen() {
    const [available, setAvailable] = React.useState(false)
    window.connectFixture = () => flushSync(() => setAvailable(true))
    return <main data-studio-viewport className="bg-[var(--codevalanche-studio-app-bg)] text-[var(--cv-fg)]">
      <div style={{ height: "calc(100vh - 84px)" }}>
        <CodevalancheStudioShellEmptyState selectedWorkspace={null} startRailWorkspace={null}
          missingIdentity={null} startScreenInUse={false} workspaces={[]} sidebarWidth={240}
          isConversationSidebarCollapsed={true} isConversationSidebarPresent={false}
          isStartingStandaloneTask={false} isOpeningLocalWorkspaceFolder={false}
          isImportingGithubProject={false} isSettingsOpen={false} error={null}
          startHarness={available ? ready : none}
          openSettings={section => record("settings", section)}
          handleStartStandaloneTask={async prompt => record("start", prompt)} />
      </div>
      <aside className="border-t p-2 text-platform-caption">
        Simulated shell callbacks <output className="block break-words">[]</output>
      </aside>
    </main>
  }
  createRoot(document.getElementById("root")).render(<Screen />)
  window.__ready = true
`

async function mount(t: TestContext, theme: "light" | "dark", prefix: string) {
  const { page, errors } = await mountMotionRegression(t, {
    entry: ENTRY,
    stubsBySpec: { "next/dynamic": "module.exports=()=>()=>null" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=> 'ltr'; exports.readCodevalancheTextDirection=()=> 'ltr'",
      "lib/codevalanche/session/codevalancheWelcomeScreenVisibility": "exports.useCodevalancheWelcomeScreenSettledAway=()=>true",
      "app/studio/_components/boot/CodevalancheStudioFirstSurfaceReadiness": "exports.useCodevalancheStudioFirstSurfaceReadiness=()=>({identityAdmitted:true,revealed:true,interactive:true})",
      "app/studio/_components/codevalancheStudioPageHeartbeatModel": "exports.startScreenProvesStudio=()=>false",
      "app/studio/_components/CodevalancheStudioMissingFolder": "exports.CodevalancheStudioMissingFolder=()=>null",
      "app/studio/_components/CodevalancheStudioFailureText": "exports.isCodevalancheStudioDeletedProjectNotice=()=>false",
      "app/studio/_components/CodevalancheStudioProjectTabBar": "exports.useCodevalancheStudioNewBarEnabled=()=>true",
      "app/studio/_components/CodevalancheStudioPanelBoundary": "exports.CodevalancheStudioPanelBoundary=({children})=>children",
      "app/studio/_components/CodevalancheStudioConversationSidebar": "exports.CodevalancheStudioConversationSidebar=()=>null",
      "app/studio/_components/CodevalancheStudioRunningWorkNotice": "exports.CodevalancheStudioRunningWorkNotice=()=>null",
      "app/studio/_components/CodevalancheStudioSettingsDialog": "exports.CodevalancheStudioSettingsDialog=()=>null",
      "app/studio/_components/codevalancheStudioTabContextMenu": "exports.useCodevalancheStudioTabContextMenu=()=>null",
      "app/studio/_components/codevalancheStudioHomeBoardsStore": "exports.useCodevalancheStudioHomeBoards=()=>({board:null})",
    },
  }, { theme, language: "en", viewport: { width: 760, height: 640 } })
  const prompt = page.getByTestId("codevalanche-start-task-prompt")
  const action = page.getByTestId("codevalanche-start-task-send")
  const calls = () => page.evaluate(() => Reflect.get(window, "calls") as string[][])
  const connect = () => page.evaluate(() => Reflect.get(window, "connectFixture")())
  const shot = async (n: number) => {
    if (getEnvironment().ASTRA_SHOTS) await page.screenshot({ path: getEnvironment().ASTRA_SHOTS + "/" + prefix + "-" + n + ".png" })
  }
  await prompt.waitFor()
  return { page, errors, prompt, action, calls, connect, shot }
}

test("Guest workspace shows Open Settings before connection and the Start task arrow when ready", async t => {
  const { page, errors, prompt, action, calls, connect, shot } = await mount(t, "light", "next-workspace")
  const beforeTyping = await action.isEnabled()
  const draft = "  Explain this invoice"
  const arrow = action.locator('[data-app-icon="ArrowUp"]')
  await prompt.fill(draft)
  await action.focus()
  const label = (await action.innerText()).trim()
  const settingsName = await page.getByTestId("codevalanche-start-task-form")
    .getByRole("button", { name: "Open Settings", exact: true }).count()
  const hasArrow = await arrow.isVisible()
  await shot(1)
  await action.click()
  const settings = await calls()
  const retained = await prompt.inputValue()
  await shot(2)
  await connect()
  await action.focus()
  const ready = { arrow: await arrow.isVisible(), name: await action.getAttribute("aria-label") }
  await shot(3)
  await page.keyboard.press("Enter")
  await shot(4)
  assert.deepEqual(errors, [])
  assert.deepEqual(settings, [["settings", "providers"]])
  assert.equal(retained, draft)
  assert.deepEqual(ready, { arrow: true, name: "Start task" })
  assert.deepEqual(await calls(), [...settings, ["start", draft]])
  assert.deepEqual({ label, settingsName, hasArrow }, { label: "Open Settings", settingsName: 1, hasArrow: false })
  assert.equal(beforeTyping, true, "setup must not require a disposable first message")
  assert.equal(await page.getByTestId("codevalanche-start-harness-detail").count(), 0)
})

test("Guest composition leaves candidate Enter to the editor before and after connection", async t => {
  const { page, errors, prompt, calls, connect, shot } = await mount(t, "dark", "next-compose")
  const draft = "Translate 日本"
  await prompt.fill(draft)
  const candidate = (composing: boolean) => prompt.evaluate((element, composing) => {
    const keyCode = composing ? 13 : 229
    const event = new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", bubbles: true, cancelable: true, isComposing: composing, keyCode,
    })
    if (event.isComposing !== composing || event.keyCode !== keyCode) throw Error("Invalid composition fixture")
    return element.dispatchEvent(event)
  }, composing)
  const observe = async () => ({
    allowed: [await candidate(true), await candidate(false)],
    calls: await calls(), draft: await prompt.inputValue(),
    focused: await prompt.evaluate(element => element === document.activeElement),
  })
  await shot(1)
  const offline = await observe()
  await shot(2)
  await page.keyboard.press("Enter")
  const settings = await calls()
  await shot(3)
  await connect()
  await prompt.focus()
  const online = await observe()
  await shot(4)
  await page.keyboard.press("Enter")
  const sent = await calls()
  await shot(5)
  assert.deepEqual(errors, [])
  const expected = { allowed: [true, true], draft, focused: true }
  const opened = [["settings", "providers"]]
  assert.deepEqual({ offline, settings, online, sent }, {
    offline: { ...expected, calls: [] }, settings: opened,
    online: { ...expected, calls: opened }, sent: [...opened, ["start", draft]],
  })
})
