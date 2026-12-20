import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../../lib/localization/bundles/roStudio.ts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

/** The terminal's find row in the real components and Studio CSS: words in the interface language, and it fits a narrow pane. */
async function mount(t: TestContext, locale: "en" | "ro", theme: "light" | "dark") {
  const copy = locale === "en" ? CODEVALANCHE_STUDIO_MESSAGES_EN : CODEVALANCHE_STUDIO_MESSAGES_RO
  const runtime = `const copy=${JSON.stringify(copy)};const translator={locale:'${locale}',formattingLocale:'${locale}',has:key=>key in copy,t:(key,values)=>{let text=copy[key]??key;if(text&&typeof text==='object')text=text[new Intl.PluralRules('${locale}').select(Number(values?.count))]??text.other;for(const[k,v]of Object.entries(values||{}))text=String(text).split('{'+k+'}').join(String(v));return text}};const snapshot={translator};exports.getCodevalancheLocalizationSnapshot=()=>snapshot;exports.getCodevalancheLocalizationServerSnapshot=()=>snapshot;exports.useCodevalancheLocalization=()=>snapshot;exports.useCodevalancheTextDirection=()=>"ltr";exports.readCodevalancheTextDirection=()=>"ltr";`
  return { copy, ...await mountMotionRegression(t, {
    stubsByModule: { "lib/localization/codevalancheLocalizationRuntime": runtime },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioTerminalFindBar} from '@/app/studio/_components/CodevalancheStudioTerminalFindBar';
      const rows=["PS C:\\\\app> npm test","Error: expected Salvează","ok 2 - saves","not ok 3 - error in label","PS C:\\\\app> "];
      const terminal={rows:24,buffer:{active:{length:rows.length,getLine:i=>rows[i]===undefined?undefined:{isWrapped:false,translateToString:()=>rows[i]}}},
        select(col,row,length){window.__selected={col,row,length}},scrollToLine(){},clearSelection(){window.__selected=null},focus(){}};
      createRoot(document.getElementById('root')).render(<main data-testid="pane" style={{position:'relative',height:120,background:'var(--ui-bg-page)'}}>
        <CodevalancheStudioTerminalFindBar terminal={terminal} focusRequest={1} onClose={()=>{window.__closed=true}}/>
      </main>);window.__ready=true;
    `,
  }, { viewport: { width: 720, height: 140 }, theme }) }
}

for (const [locale, theme] of [["en", "light"], ["ro", "light"], ["ro", "dark"]] as const) test(`${locale} ${theme}: the find row counts matches in the interface language and fits a narrow pane`, async t => {
  const { page, errors, copy } = await mount(t, locale, theme)
  const input = page.getByTestId("codevalanche-studio-pty-find-input")
  await input.waitFor()
  assert.equal(await input.getAttribute("aria-label"), copy["studio.terminal.find.label"])
  await input.fill("error")
  const count = copy["studio.terminal.find.count"].replace("{current}", "2").replace("{total}", "2")
  assert.equal(await page.getByTestId("codevalanche-studio-pty-find-count").innerText(), count)
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __selected: unknown }).__selected), { col: 11, row: 3, length: 5 })
  assert.equal(await page.getByTestId("codevalanche-studio-pty-find-previous").getAttribute("aria-label"), copy["studio.terminal.find.previous"])
  const shots = process.env.FIND_SCREENSHOTS
  if (shots) await page.getByTestId("pane").screenshot({ path: `${shots}/terminal-find-${locale}-${theme}-720.png` })
  await page.setViewportSize({ width: 320, height: 140 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, "the row never widens the page")
  if (shots) await page.getByTestId("pane").screenshot({ path: `${shots}/terminal-find-${locale}-${theme}-320.png` })
  await input.fill("nimic-de-gasit")
  assert.equal(await page.getByTestId("codevalanche-studio-pty-find-count").innerText(), copy["studio.terminal.find.none"])
  assert.deepEqual(errors, [])
})
