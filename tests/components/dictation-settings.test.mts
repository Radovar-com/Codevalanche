import { listCodevalancheLocaleBundles } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import test from "node:test"
import { CODEVALANCHE_SETTINGS_SEARCH_KEYS } from "../../app/studio/settings/_components/codevalancheSettingsSearchSchema.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { dictationWordsCopy } from "../../lib/localization/codevalancheDictationWordsCopy.ts"
import assert from "node:assert/strict"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../helpers/localizedTexts.mts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

// Every language is read below; the app itself downloads only the chosen one.
await listCodevalancheLocaleBundles()

test("dictionary is searchable in Voice and has controls in every supported locale", () => {
  assert.ok(CODEVALANCHE_SETTINGS_SEARCH_KEYS.voice?.includes("studio.dictationWords.title"))
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    assert.ok(Object.values(dictationWordsCopy(locale)).every(label => label.trim()))
  }
})

test("Voice settings and the mounted composer share local rules for batch and settled live speech", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": `
        const messages = ${JSON.stringify(CODEVALANCHE_SETTINGS_MESSAGES_EN)}
        exports.useCodevalancheTextDirection = () => "ltr"
        exports.useCodevalancheLocalization = exports.getCodevalancheLocalizationSnapshot = () => ({ translator: {
          locale: "en", formattingLocale: "en-US", t: key => messages[key] || key
        } })
      `,
      "app/studio/settings/_components/ApiKeysSection": "",
      "app/studio/settings/_components/CodevalancheKeyboardShortcutRecorder": "",
      "app/studio/settings/_components/CodevalancheNaturalVoicePanel": "",
      "app/studio/_components/useCodevalancheVoiceSystemVoices": "",
      "app/studio/_components/containers/codevalancheStudioUiStateOverride": "exports.useCodevalancheStudioUiStateOverride = () => null",
      "app/studio/_components/useCodevalancheDesktopVoicePreferences": "exports.useCodevalancheDesktopVoicePreferences = () => window.preferences",
      "lib/client-runtime/codevalancheRouteRequest": `
        exports.requestCodevalancheRoute = async (path, request) => {
          if (request.method === "GET") return Response.json({ available: true, engine: "local" })
          window.upload = request.body
          if (window.hold) await new Promise(resolve => { window.resume = resolve })
          return Response.json({ ok: true, text: window.phrase })
        }
      `,
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheDesktopSettingsVoiceSectionView} from "@/app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection"
      import {Dialog, DialogContent, DialogTitle} from "@/components/ui/dialog"
      import {DictationWordsButton} from "@/app/studio/_components/DictationWordsDialog"
      import {useCodevalancheComposerVoiceDictation} from "@/app/studio/_components/useCodevalancheComposerVoiceDictation"
      import {createDefaultCodevalancheDesktopVoiceSettings} from "@/lib/desktop/voice/codevalancheDesktopVoiceSettings"
      import {beginCodevalancheLiveDictationDraft, renderCodevalancheLiveDictationDraft} from "@/app/studio/_components/codevalancheComposerLiveDictationDraft"
      const subject = {tenantId:"test", userId:"demo"}
      window.preferences = createDefaultCodevalancheDesktopVoiceSettings()
      function App() {
        const voice = useCodevalancheComposerVoiceDictation("demo", "BlueSky", [], subject, "one")
        window.probe = async (phrase, initialValue = 'blue sky') => {
          const initial = beginCodevalancheLiveDictationDraft(initialValue, null)
          window.phrase = phrase
          const answer = await voice.transcribe({wav: new Uint8Array(44), durationMs: 400})
          const typed = window.typed ?? initialValue
          const live = voice.live.writeSettledText(phrase)
          const rendered = renderCodevalancheLiveDictationDraft(initial, typed,
            { committed:[live], provisional:[] }, null)
          return [answer.text, rendered.value, window.upload.includes("Șir")]
        }
        window.__ready = !!voice.live
        return <Dialog open>
          <DialogContent closeLabel="Close" aria-describedby={undefined} className="max-h-[90dvh] overflow-y-auto">
            <DialogTitle>Settings</DialogTitle>
            <CodevalancheDesktopSettingsVoiceSectionView status={null} voiceSettings={window.preferences}
              canSaveVoiceSettings={true} voices={[]} pendingModelIds={[]} shortcut={null}
              dictionary={<DictationWordsButton subject={subject} workspaceId="one"/>}/>
          </DialogContent>
        </Dialog>
      }
      createRoot(document.getElementById("root")).render(<App/>)
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { initialCss: await motionRegressionCss() })
  page.setDefaultTimeout(5000)
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click()
  const check = async (input: string, output: string) => {
    assert.deepEqual(await page.evaluate(`window.probe(${JSON.stringify(input)})`), [output, "blue sky " + output, false])
  }
  await click("Dictation dictionary")
  await page.getByTestId("dictation-heard").fill(" blue   sky ")
  await page.getByTestId("dictation-written").fill("Șir Nou")
  await click("Save")
  await check("blue sky", "Șir Nou")
  await check("„BLUE sky”, git switch blue sky", "„Șir Nou”, git switch blue sky")
  await page.evaluate('window.hold = true; void (window.result = window.probe("blue sky", "blue"))')
  await page.waitForFunction("!!window.resume")
  await page.evaluate('window.typed = "blue sky, BLUE sky"')
  await click("Ignore blue sky")
  assert.deepEqual(await page.evaluate("window.hold = false; window.resume(); window.result"),
    ["BlueSky", "blue sky, BLUE sky BlueSky", false])
  await page.evaluate("window.typed = undefined")
  await check("blue sky", "BlueSky")
  await page.reload()
  await page.waitForFunction("window.__ready")
  await click("Dictation dictionary")
  await click("Enable blue sky")
  await check("blue sky", "Șir Nou")
  await click("Edit blue sky")
  await page.getByTestId("dictation-heard").fill("nori")
  await click("Save")
  await check("blue sky, nori", "BlueSky, Șir Nou")
  await page.getByTestId("dictation-heard").fill("blue sky")
  await page.getByRole("checkbox", { name: "Protect phrase" }).check()
  await click("Save")
  await check("BLUE sky", "BLUE sky")
  await page.setViewportSize({ width: 360, height: 600 })
  const dialog = page.getByRole("dialog", { name: "Dictation dictionary" })
  assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true)
  await click("Remove blue sky")
  await check("blue sky", "BlueSky")
  await click("Remove nori")
  await check("nori", "nori")
  await click("All projects")
  await page.getByTestId("dictation-heard").fill("nori")
  await page.getByTestId("dictation-written").fill("Șir Global")
  await page.getByTestId("dictation-written").press("Enter")
  await check("nori", "Șir Global")
  await page.getByTestId("dictation-heard").fill("o'neil")
  await page.getByTestId("dictation-written").fill("O’Neil")
  await click("Save")
  await page.getByTestId("dictation-heard").fill("O’NEIL")
  await page.getByTestId("dictation-written").fill("Duplicate")
  await click("Save")
  await page.getByRole("alert").waitFor()
  await check("«O'Neil», nori", "«O’Neil», Șir Global")
  await page.keyboard.press("Escape")
  await page.getByRole("dialog", { name: "Settings" }).waitFor()
  assert.deepEqual(errors, [])
})
