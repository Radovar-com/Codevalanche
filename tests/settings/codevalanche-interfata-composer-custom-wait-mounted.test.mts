/**
 * Audit interfață, Setări > Composer > „Wait before continuing” > Custom.
 *
 * Câmpul era legat direct de valoarea salvată și salva la fiecare tastă,
 * limitat la 1–1440: ștergerea cifrelor salva 1 minut, iar „30” tastat după
 * ștergere devenea „130”. Câmpul se dezactiva cât rula fiecare salvare, deci
 * tastele apăsate atunci se pierdeau. Omul trebuie să poată tasta un număr,
 * iar setarea se salvează o dată, la ieșirea din câmp sau la Enter.
 */
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { expect, type Locator, type Page } from "@playwright/test"

import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../../lib/localization/bundles/enSettings.ts"

const settingsTranslator = `const copy=${JSON.stringify(CODEVALANCHE_SETTINGS_MESSAGES_EN)};
  exports.translateCodevalancheSettings=(key,values)=>{let text=copy[key]??key;if(typeof text==='object')text=text.other;for(const [k,v] of Object.entries(values||{}))text=text.split('{'+k+'}').join(String(v));return text};`

type SaveSnapshot = { requested: number[]; confirmed: number[]; minutes: number }

declare global {
  interface Window {
    __customWaitSave: { read(): SaveSnapshot; confirm(): void }
  }
}

let script: Promise<string> | undefined
async function mount(t: TestContext) {
  script ??= buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheSettingsLocalization": settingsTranslator,
      "app/studio/settings/_components/CodevalancheComposerPredictionSetting": "exports.CodevalancheComposerPredictionSetting=()=>null;",
    },
    entry: `import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheDesktopSettingsComposerSection} from '@/app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection';
      import {createDefaultCodevalancheDesktopComposerSettings} from '@/lib/desktop/settings/notificationAndComposerSettings';
      const requested=[],confirmed=[],pending=[];
      // Cititorul de setări al aplicației nu are server aici; răspunde ca un PC fără setări salvate.
      {const own=window.fetch;window.fetch=(url,options)=>String(url).endsWith("/api/codevalanche-desktop/settings")?Promise.resolve(new Response(JSON.stringify({ok:true,settings:null}),{headers:{"content-type":"application/json"}})):own(url,options)}
      function App(){
        const [settings,setSettings]=React.useState({...createDefaultCodevalancheDesktopComposerSettings(),autoContinueNonCriticalQuestions:true,autoContinueWaitMinutes:45});
        const [saving,setSaving]=React.useState(false);
        const onChange=next=>{
          requested.push(next.autoContinueWaitMinutes);
          setSaving(true);
          pending.push(()=>{
            confirmed.push(next.autoContinueWaitMinutes);
            setSettings(next);
            setSaving(false);
          });
        };
        window.__customWaitSave={
          read:()=>({requested:[...requested],confirmed:[...confirmed],minutes:settings.autoContinueWaitMinutes}),
          confirm:()=>{const save=pending.shift();if(!save)throw new Error('No pending custom wait save');save();},
        };
        return <CodevalancheDesktopSettingsComposerSection harnessCapabilities={{nativeSteering:true,safeQuestionResume:true}} settings={settings} isSaving={saving} canSave={true} onChange={onChange}/>;
      }
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`,
  })
  return openCodevalancheChromiumBundle(t, await script, { fakeClock: true })
}

const readSave = (page: Page) => page.evaluate(() => window.__customWaitSave.read())

async function confirmSave(page: Page, field: Locator, minutes: number) {
  await expect(field).toBeDisabled()
  assert.deepEqual(await readSave(page), { requested: [minutes], confirmed: [], minutes: 45 })
  await page.evaluate(() => window.__customWaitSave.confirm())
  await expect(field).toBeEnabled()
  await expect(field).toHaveValue(String(minutes))
}

test("Custom: golirea câmpului nu salvează 1 minut, iar 30 tastat se salvează o dată, ca 30", async (t) => {
  const { page, errors } = await mount(t)
  t.after(() => assert.deepEqual(errors, []))
  const field = page.getByRole("spinbutton", { name: "Custom wait in minutes" })
  await field.waitFor()
  assert.equal(await field.inputValue(), "45")
  await field.click()
  await page.keyboard.press("Control+A")
  await page.keyboard.press("Backspace")
  await expect(field).toHaveValue("")
  await page.clock.runFor(120)
  assert.deepEqual(await readSave(page), { requested: [], confirmed: [], minutes: 45 },
    "un câmp gol în timpul tastării nu este o valoare de salvat")
  await page.keyboard.type("30")
  await expect(field).toHaveValue("30")
  await page.clock.runFor(120)
  assert.deepEqual(await readSave(page), { requested: [], confirmed: [], minutes: 45 }, "draftul se salvează la confirmare")
  await page.keyboard.press("Enter")
  await expect(field).not.toBeFocused()
  await confirmSave(page, field, 30)
  await field.focus()
  await page.keyboard.press("Tab")
  await expect(field).not.toBeFocused()
  // Keep the duplicate-write observation window on the browser's clock.
  await page.clock.runFor(120)
  assert.deepEqual(await readSave(page), { requested: [30], confirmed: [30], minutes: 30 },
    "Enter și blur nu cer o a doua scriere")
})

test("Custom: un câmp lăsat gol revine la valoarea salvată, iar o valoare prea mare se limitează la ieșire", async (t) => {
  const { page, errors } = await mount(t)
  t.after(() => assert.deepEqual(errors, []))
  const field = page.getByRole("spinbutton", { name: "Custom wait in minutes" })
  await field.waitFor()
  for (const draft of ["", "   "]) {
    await field.click()
    await page.keyboard.press("Control+A")
    await page.keyboard.press("Backspace")
    if (draft) await page.keyboard.type(draft)
    await expect(field).toHaveValue("")
    await page.keyboard.press("Tab")
    await expect(field).not.toBeFocused()
    await page.clock.runFor(120)
    await expect(field).toHaveValue("45")
    assert.deepEqual(await readSave(page), { requested: [], confirmed: [], minutes: 45 },
      "un câmp gol sau cu spații nu cere salvare la blur")
  }
  await field.click()
  await page.keyboard.press("Control+A")
  await page.keyboard.type("99999")
  await page.keyboard.press("Tab")
  await confirmSave(page, field, 1440)
  await page.clock.runFor(120)
  assert.deepEqual(await readSave(page), { requested: [1440], confirmed: [1440], minutes: 1440 })
})
