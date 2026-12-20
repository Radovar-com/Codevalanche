import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../../lib/localization/bundles/roStudio.ts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { typographyScaleToCssVars } from "../../lib/ui/typography-scale.ts"

async function mount(t: TestContext, locale: "en" | "ro", recovery = false) {
  const copy = locale === "en" ? CODEVALANCHE_STUDIO_MESSAGES_EN : CODEVALANCHE_STUDIO_MESSAGES_RO
  const runtime = `const copy=${JSON.stringify(copy)};const translator={locale:'${locale}',formattingLocale:'${locale}',has:key=>key in copy,t:(key,values)=>{let text=copy[key]??key;if(text&&typeof text==='object')text=text[new Intl.PluralRules('${locale}').select(Number(values?.count))]??text.other;for(const[k,v]of Object.entries(values||{}))text=String(text).split('{'+k+'}').join(String(v));return text}};const snapshot={translator};exports.getCodevalancheLocalizationSnapshot=()=>snapshot;exports.getCodevalancheLocalizationServerSnapshot=()=>snapshot;exports.useCodevalancheLocalization=()=>snapshot;exports.useCodevalancheTextDirection=()=>"ltr";exports.readCodevalancheTextDirection=()=>"ltr";`
  return { copy, ...await mountMotionRegression(t, {
    stubsByModule: { "lib/localization/codevalancheLocalizationRuntime": runtime },
    stubsBySpec: { "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('no diagrams in fixture')}};" },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {TooltipProvider} from '@/components/ui/tooltip';
      import {ErrorState,LoadingState} from '@/components/ui/screen-states';
      import {CodevalancheStudioFailureText,CodevalancheStudioDisplayMessageText} from '@/app/studio/_components/CodevalancheStudioFailureText';
      import {translateCodevalancheStudio as t,translateCodevalancheStudioDisplayMessage as shown} from '@/lib/localization/codevalancheStudioLocalization';
      import {InterruptedRecoveryRow} from '@/app/studio/_components/CodevalancheResponseTimelineRecoveryRows';
      import {buildCodevalancheResponseTimelineParts} from '@/app/studio/_components/codevalancheResponseTimelineModel';
      import {ChatMessage} from '@/app/studio/_components/CodevalancheStudioChatTimeline';
      const failure={sentence:t('studio.runStatus.failureUnknown'),code:'CV-RUN-001',detail:'CV-TURN-002: internal diagnostic'};
      window.__visibleMessage={failure,retries:0,decisions:[]};
      const projection={runId:'fixture-run',status:'interrupted',childActivities:[],agentPlan:null,recoveryChoices:['continue','stop'],failedReason:'external_agent_interrupted_by_runtime_restart',
        recovery:{lastConfirmedToolCallId:null,uncertainToolCallId:'private-tool-id',verification:'not_checked',finding:null}};
      const parts=buildCodevalancheResponseTimelineParts({projection,runHistory:[],isRunningAgent:false,runningMode:'write',runningStatusLabel:'',runningElapsedMs:0,showLiveStatus:false,runningReviewCompare:null,workspaceRevisionNotice:null});
      const part=parts.find(part=>part.kind==='recovery');
      const noop=()=>{};
      createRoot(document.getElementById('root')).render(<TooltipProvider><main style={{maxWidth:620,padding:12}}>
        ${recovery ? `<ChatMessage id="partial-answer" role="assistant" title="Codex" body="Partial answer retained after restart." createdAt="2026-11-04T12:00:00Z" workspaceId="fixture" workspaceRoot="C:/fixture" conversationId="conversation" changedPaths={[]} changedFiles={[]} changedFileDiffs={[]} onCopy={noop} onToggleChangedFiles={noop}/>
        <section data-testid="interruption-card"><InterruptedRecoveryRow part={part} pendingAction={null} onAction={decision=>window.__visibleMessage.decisions.push(decision)}/></section>
        <section data-testid="loading-card"><LoadingState label={t('studio.sideChat.opening')} rows={1}/></section>` : `
        <section data-testid="sidechat-error"><ErrorState message={t('studio.sideChat.sessionRequired')} retryLabel={t('studio.core.tryAgain')} onRetry={()=>window.__visibleMessage.retries++}><p>Retained content</p></ErrorState></section>
        <section data-testid="failure-object"><CodevalancheStudioFailureText failure={failure}/></section>
        <section data-testid="message-key"><CodevalancheStudioDisplayMessageText message={{key:'studio.sideChat.accessDenied'}}/></section>
        <section data-testid="raw-string"><CodevalancheStudioDisplayMessageText message={'Keep the partial answer. [CV-TURN-001] Try again.'}/></section>
        <section data-testid="standalone-code"><ErrorState message="CV-RUN-001" retryLabel={t('studio.core.tryAgain')} onRetry={noop}/></section>
        <section data-testid="standalone-advice"><ErrorState message="CV-TURN-001: Retry this message." retryLabel={t('studio.core.tryAgain')} onRetry={noop}/></section>
        <div data-testid="message-tooltip" title={shown({key:'studio.sideChat.rateLimited'})}>Hover</div>`}
      </main></TooltipProvider>);window.__ready=true;
    `,
  }, { viewport: { width: 720, height: 850 } }) }
}

for (const locale of ["en", "ro"] as const) test(`${locale}: actual final error/message renderers hide support markers and retain advice and diagnostics`, async t => {
  const { page, errors, copy } = await mount(t, locale)
  assert.doesNotMatch(await page.locator('main').innerText(), /CV-(?:RUN|TURN|CHAT)-/u)
  assert.doesNotMatch(await page.getByTestId('message-tooltip').getAttribute('title') ?? '', /CV-/u)
  assert.equal(await page.getByTestId('raw-string').innerText(), 'Keep the partial answer. Try again.')
  assert.equal(await page.getByTestId('standalone-code').getByRole('alert').locator('p').innerText(), copy['studio.failure.actionFailed'])
  assert.equal(await page.getByTestId('standalone-advice').getByRole('alert').locator('p').innerText(),'Retry this message.')
  assert.equal(await page.getByText('Retained content', { exact: true }).count(), 1)
  await page.getByTestId('sidechat-error').getByRole('button').click()
  assert.equal(await page.evaluate(() => (window as any).__visibleMessage.retries), 1)
  await page.setViewportSize({width:320,height:850})
  const retry=page.getByTestId('sidechat-error').getByRole('button')
  await retry.hover()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth+1), true)
  const gap=await page.getByTestId('sidechat-error').getByRole('alert').evaluate(element=>{
    const text=element.querySelector('p')!.getBoundingClientRect(),button=element.querySelector('button')!.getBoundingClientRect()
    return button.top-text.bottom
  })
  assert.ok(gap>=6,'hovered Retry keeps space below the error advice')
  assert.deepEqual(await page.evaluate(() => [(window as any).__visibleMessage.failure.code, (window as any).__visibleMessage.failure.detail]), ['CV-RUN-001','CV-TURN-002: internal diagnostic'])
  assert.deepEqual(errors, [])
})

for (const locale of ["en", "ro"] as const) test(`${locale}: interrupted Codex keeps its actual partial message and translated Continue card at narrow width`, async t => {
  const { page, errors, copy } = await mount(t, locale, true)
  await page.getByText('Partial answer retained after restart.', { exact: true }).waitFor()
  const card=page.getByTestId('interruption-card')
  assert.equal(await card.getByText(copy['studio.runCard.interrupted.title'], { exact: true }).count(), 1)
  assert.doesNotMatch(await card.innerText(), /Blocked|CV-|private-tool-id|external_agent_/u)
  const continueButton=card.getByRole('button', {name:copy['studio.runCard.interrupted.continue'],exact:true})
  await continueButton.hover()
  await continueButton.click()
  assert.deepEqual(await page.evaluate(() => (window as any).__visibleMessage.decisions), ['continue'])
  await page.setViewportSize({width:320,height:850})
  await continueButton.hover()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth+1), true)
  const buttons=await card.getByRole('button').evaluateAll(buttons=>buttons.map(button=>{const r=button.getBoundingClientRect();return{left:r.left,right:r.right,top:r.top,bottom:r.bottom}}))
  for(let i=1;i<buttons.length;i++) assert.ok(buttons[i].left>=buttons[i-1].right+3 || buttons[i].top>=buttons[i-1].bottom+3,'recovery controls retain hover spacing')
  await page.getByTestId('loading-card').getByRole('status').waitFor()
  assert.equal(await page.getByTestId('loading-card').getByRole('status').getAttribute('aria-busy'),'true')
  assert.equal(await page.getByTestId('loading-card').getByText(copy['studio.sideChat.opening'],{exact:true}).count(),1)
  assert.deepEqual(errors, [])
})

// One scale (16 Nov 2026): the decision row keeps its actions beside the text while the text keeps 320 units, else they wrap under it; nothing overflows.
test("one scale: the interrupted-run card puts its actions beside the text at 14/700 px and under it when narrow or at 24", async t => {
  const { page, errors, copy } = await mount(t, "en", true)
  await page.setViewportSize({ width: 900, height: 850 })
  const card = page.getByTestId('interruption-card')
  await card.getByRole('button', { name: copy['studio.runCard.interrupted.continue'], exact: true }).waitFor()
  const layout = () => card.evaluate(section => {
    const actions = section.querySelector('button')!.parentElement!, body = actions.previousElementSibling!, box = actions.parentElement!
    const css = getComputedStyle(box), r = (node: Element) => node.getBoundingClientRect()
    const inner = { left: r(box).left + parseFloat(css.borderLeftWidth) + parseFloat(css.paddingLeft), right: r(box).right - parseFloat(css.borderRightWidth) - parseFloat(css.paddingRight) }
    const overflow = [...box.querySelectorAll('*')].some(node => r(node).width > 0 && (r(node).right > r(box).right + 0.5 || r(node).left < r(box).left - 0.5)) || box.scrollWidth > box.clientWidth
    return { body: { left: r(body).left, right: r(body).right, top: r(body).top, bottom: r(body).bottom }, actions: { left: r(actions).left, right: r(actions).right, top: r(actions).top }, inner, overflow }
  })
  const measured: Record<string, unknown> = {}
  for (const [label, size, column] of [["14/700", 14, 700], ["14/320", 14, 320], ["24/700", 24, 700]] as const) {
    await page.evaluate(({ vars, column }) => { for (const [name, value] of Object.entries(vars)) document.documentElement.style.setProperty(name, value); document.querySelector('main')!.style.maxWidth = `${column}px` }, { vars: typographyScaleToCssVars(size), column })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const m = await layout()
    measured[label] = m
    assert.equal(m.overflow, false, `${label}: nothing overflows the card`)
    if (label === "14/700") {
      assert.ok(m.actions.left >= m.body.right - 0.5 && m.actions.top < m.body.bottom, `${label}: actions sit beside the text on its line`)
    } else {
      assert.ok(m.actions.top >= m.body.bottom - 0.5, `${label}: actions wrap under the text`)
      assert.ok(Math.abs(m.actions.left - m.inner.left) <= 0.5 && Math.abs(m.actions.right - m.inner.right) <= 0.5, `${label}: actions take the full line`)
      assert.ok(Math.abs(m.body.right - m.inner.right) <= 0.5, `${label}: the text takes the full width of its line`)
    }
  }
  console.log("decision row measurements", JSON.stringify(measured))
  assert.deepEqual(errors, [])
})
