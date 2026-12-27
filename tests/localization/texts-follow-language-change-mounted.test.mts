import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// 26 Dec 2026: after another language was picked, the window buttons and the sentence under
// "Set up dictation" stayed in the previous one until the page was loaded again.
test("the window buttons and the dictation sentence follow a change of language", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "app/studio/_components/containers/codevalancheStudioUiStateOverride": "exports.useCodevalancheStudioUiStateOverride = () => null",
      "app/studio/_components/useCodevalancheDesktopVoicePreferences": "exports.useCodevalancheDesktopVoicePreferences = () => window.preferences",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheWindowControls} from "@/app/studio/_components/CodevalancheWindowControls"
      import {useCodevalancheComposerVoiceDictation} from "@/app/studio/_components/useCodevalancheComposerVoiceDictation"
      import {createDefaultCodevalancheDesktopVoiceSettings} from "@/lib/desktop/voice/codevalancheDesktopVoiceSettings"
      import {createDefaultCodevalancheDesktopLocalizationSettings} from "@/lib/localization/codevalancheLocalizationSettingsContract"
      import {installCodevalancheLocalizationSource, refreshCodevalancheLocalization} from "@/lib/localization/codevalancheLocalizationRuntime"
      const settings = createDefaultCodevalancheDesktopLocalizationSettings()
      window.pick = uiLocale => {
        installCodevalancheLocalizationSource(async () => ({ settings: { ...settings, uiLocale }, writable: true }))
        return refreshCodevalancheLocalization({ invalidate: true }).then(() => {})
      }
      window.preferences = createDefaultCodevalancheDesktopVoiceSettings()
      window.fetch = async () => Response.json({ available: false, reason: "none", reasonCode: "no-local-engine" })
      const call = async () => {}
      window.codevalancheDesktop = { windowControls: { rendererDrawsControls: true, stripHeight: 36,
        dragRegionAttribute: "data-tauri-drag-region", minimize: call, toggleMaximize: call, close: call } }
      const Voice = React.memo(() => {
        const {engine} = useCodevalancheComposerVoiceDictation("demo")
        return <p>{engine.kind === "none" ? engine.message : engine.kind}</p>
      })
      window.pick("en").then(() => createRoot(document.getElementById("root")).render(<><CodevalancheWindowControls/><Voice/></>)).then(() => { window.__ready = true })
    `,
  })
  const { page } = await openCodevalancheChromiumBundle(t, script)
  const texts = () => page.evaluate(() => [
    ...[...document.querySelectorAll("button")].map(button => button.getAttribute("aria-label")),
    document.querySelector("p")!.textContent,
  ])
  await page.getByText("No speech engine is on this computer yet.").waitFor()
  const english = await texts()
  assert.deepEqual(english.slice(0, 3), ["Minimize", "Maximize or restore", "Close"])
  await page.evaluate(() => (window as any).pick("de"))
  // Every text has to change by itself; one that keeps the old language runs out the wait.
  await page.waitForFunction(before => [
    ...[...document.querySelectorAll("button")].map(button => button.getAttribute("aria-label")),
    document.querySelector("p")!.textContent,
  ].every((text, index) => text !== before[index]), english, { timeout: 5_000 })
  const german = await texts()
  assert.equal(german.length, english.length)
  german.forEach((text, index) => assert.notEqual(text, english[index]))
})
