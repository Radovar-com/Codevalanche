import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../../lib/localization/bundles/roStudio.ts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

/** Tipar 3 in the real live row and Studio CSS: before the agent answers, the one live line names the step the message reached. */
async function mount(t: TestContext, locale: "en" | "ro", theme: "light" | "dark", handoff: "received" | "handed") {
  const copy = locale === "en" ? CODEVALANCHE_STUDIO_MESSAGES_EN : CODEVALANCHE_STUDIO_MESSAGES_RO
  const runtime = `const copy=${JSON.stringify(copy)};const translator={locale:'${locale}',formattingLocale:'${locale}',has:key=>key in copy,t:(key,values)=>{let text=copy[key]??key;if(text&&typeof text==='object')text=text[new Intl.PluralRules('${locale}').select(Number(values?.count))]??text.other;for(const[k,v]of Object.entries(values||{}))text=String(text).split('{'+k+'}').join(String(v));return text}};const snapshot={translator};exports.getCodevalancheLocalizationSnapshot=()=>snapshot;exports.getCodevalancheLocalizationServerSnapshot=()=>snapshot;exports.useCodevalancheLocalization=()=>snapshot;exports.useCodevalancheTextDirection=()=>"ltr";exports.readCodevalancheTextDirection=()=>"ltr";`
  return { copy, ...await mountMotionRegression(t, {
    stubsByModule: { "lib/localization/codevalancheLocalizationRuntime": runtime },
    stubsBySpec: { "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('no diagrams in fixture')}};" },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {TooltipProvider} from '@/components/ui/tooltip';
      import {buildCodevalancheResponseTimelineParts} from '@/app/studio/_components/codevalancheResponseTimelineModel';
      import {LiveRow} from '@/app/studio/_components/CodevalancheResponseTimelineRunRows';
      const projection={runId:'fixture-run',status:'running_external_agent',childActivities:[],agentPlan:null,handoff:'${handoff}'};
      const parts=buildCodevalancheResponseTimelineParts({projection,runHistory:[],isRunningAgent:true,runningMode:'write',runningStatusLabel:'',runningElapsedMs:4000,showLiveStatus:true,runningReviewCompare:null,workspaceRevisionNotice:null});
      createRoot(document.getElementById('root')).render(<TooltipProvider><main data-testid="turn" style={{maxWidth:620,padding:12}}>
        {parts.map(part=>part.kind==='live'?<LiveRow key={part.id} part={part} providerDriverId="codex"/>:null)}
      </main></TooltipProvider>);window.__ready=true;
    `,
  }, { viewport: { width: 720, height: 160 }, theme }) }
}

for (const [locale, theme] of [["en", "light"], ["ro", "light"], ["ro", "dark"]] as const) {
  for (const handoff of ["received", "handed"] as const) test(`${locale} ${theme} ${handoff}: the live line names the step`, async t => {
    const { page, errors, copy } = await mount(t, locale, theme, handoff)
    const expected = copy[`studio.liveStatus.handoff.${handoff}`]
    await page.getByText(expected).first().waitFor()
    const shots = process.env.TIPAR3_SCREENSHOTS
    if (shots) await page.getByTestId("turn").screenshot({ path: `${shots}/tipar3-${handoff}-${locale}-${theme}-720.png` })
    await page.setViewportSize({ width: 320, height: 160 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, "the step never widens the page")
    if (shots) await page.getByTestId("turn").screenshot({ path: `${shots}/tipar3-${handoff}-${locale}-${theme}-320.png` })
    assert.deepEqual(errors, [])
  })
}
