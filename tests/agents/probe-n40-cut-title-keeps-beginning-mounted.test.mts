// N40: a cut title loses its end, never its beginning, whatever the interface's direction and the title's own.
// Control: a title in the direction of the interface keeps its beginning today.
import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

for (const direction of ["rtl", "ltr"] as const) test(`probe_n40: a cut sidebar title keeps its beginning (${direction} interface)`, async t => {
  const { page } = await mountMotionRegression(t, {
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `import React from 'react';import{createRoot}from'react-dom/client';
      import{CodevalancheStudioSidebarCardBody as Body,sidebarCardDataAttributes as facts}from'@/app/studio/_components/CodevalancheStudioSidebarCard';
      const titles={ltr:'Detailed translation of the whole report into three languages',rtl:'مراجعة التقرير الشهري قبل اجتماع نهاية الشهر مع المحاسب'};
      createRoot(document.getElementById('root')).render(<div className="cv-sb" style={{width:240}}>{Object.entries(titles).map(([id,title])=><button key={id} type="button" className="cv-sbc" data-case={id} style={{width:240}} {...facts({signal:null})}><Body title={title} signal={null}/></button>)}</div>);window.__ready=true;`,
  }, { viewport: { width: 500, height: 400 }, theme: "light", direction, language: direction === "rtl" ? "ar" : "en" })
  const beginning = (id: string) => page.locator(`[data-case="${id}"] [data-sidebar-title-track]`).evaluate((track: HTMLElement) => {
    const range = document.createRange(), words = document.createTreeWalker(track, NodeFilter.SHOW_TEXT).nextNode()!
    range.setStart(words, 0); range.setEnd(words, 1)
    const first = range.getBoundingClientRect(), box = track.getBoundingClientRect()
    return { cut: track.scrollWidth > track.clientWidth, seen: first.left >= box.left - 1 && first.right <= box.right + 1 }
  })
  await page.locator('[data-case="rtl"] [data-sidebar-title-track]').waitFor()
  const other = direction === "rtl" ? "ltr" : "rtl"
  assert.deepEqual(await beginning(direction), { cut: true, seen: true }, "control: the interface's own direction")
  assert.deepEqual(await beginning(other), { cut: true, seen: true }, "the other direction")
})
