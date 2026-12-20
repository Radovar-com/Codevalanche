import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import test from 'node:test'
import type { Locator, Page } from 'playwright'
import { mountMotionRegression } from '../../../tests/_helpers/codevalancheMotionRegression.mts'
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from '../../../tests/_helpers/codevalancheChromiumComponentBundle.mts'
import { checkRelations } from '../relatii.mjs'

type Rule = { id:string; selector:string; count:number; kind:string; edge?:string; text?:string }
type Sheet = { id:string; rules:Rule[] }
export async function focused(target: Locator) {
  const page = target.page()
  try {
    await page.waitForFunction(el => document.activeElement === el, await target.elementHandle(), {timeout:1800})
  } catch {
    assert.fail(JSON.stringify({
      rule:'focus return or order',
      expected:await target.evaluate(el=>el.outerHTML.slice(0,200)),
      measured:await page.evaluate(()=>document.activeElement?.outerHTML.slice(0,200))
    }))
  }
  await target.evaluate(async el => {
    await Promise.all(el.getAnimations({subtree:true}).map(a=>a.finished.catch(()=>{})))
  })
  const state = await target.evaluate(el => {
    const row = el.closest('[data-slot=activity-row]')
    const idleRow = row?.cloneNode(true) as HTMLElement | undefined
    if (row && idleRow) row.after(idleRow)
    const copy = el.cloneNode(true) as HTMLElement
    el.after(copy)
    const idle = getComputedStyle(copy)
    const s = getComputedStyle(el)
    const result = {
      keyboard:el.matches(':focus-visible'),
      outline:s.outlineStyle !== 'none' && parseFloat(s.outlineWidth)>0 && s.outlineColor !== 'rgba(0, 0, 0, 0)',
      shadow:s.boxShadow !== idle.boxShadow && s.boxShadow !== 'none',
      border:parseFloat(s.borderTopWidth)>0 && s.borderTopColor !== idle.borderTopColor,
      background:s.backgroundColor !== idle.backgroundColor || Boolean(row && idleRow &&
        getComputedStyle(row).backgroundColor !== getComputedStyle(idleRow).backgroundColor)
    }
    idleRow?.remove()
    copy.remove()
    return result
  })
  assert.ok(state.keyboard && (state.outline || state.shadow || state.background || state.border), JSON.stringify(state))
}
async function measure(page:Page, sheet:Sheet) {
  return Object.fromEntries(await Promise.all(sheet.rules.map(async rule => [rule.id, await page.locator(rule.selector).evaluateAll(els => els.map(el => {
    const b=el.getBoundingClientRect(), s=getComputedStyle(el)
    const range=document.createRange()
    range.selectNodeContents(el)
    const rects=Array.from(range.getClientRects())
    let left=b.left, right=b.right, top=b.top, bottom=b.bottom
    for(let p=el.parentElement;p;p=p.parentElement) {
      const r=p.getBoundingClientRect(), style=getComputedStyle(p)
      if(style.overflowX!=='visible') {left=Math.max(left,r.left);right=Math.min(right,r.right)}
      if(style.overflowY!=='visible') {top=Math.max(top,r.top);bottom=Math.min(bottom,r.bottom)}
    }
    return {...b.toJSON(),text:el.textContent,fullName:el.closest('[title]')?.getAttribute('title'),
      ellipsis:s.overflowX==='hidden' && s.whiteSpace==='nowrap' && s.textOverflow==='ellipsis',
      contained:rects.length>0 && rects.every(r=>r.left>=left && r.right<=right && r.top>=top && r.bottom<=bottom),
      textBounds:rects.map(r=>r.toJSON())}
  }))])))
}
export function mounted(sheet:Sheet, entry:string, prepare:(page:Page)=>Promise<void>, keyboard:(page:Page)=>Promise<void>, stubs:Record<string,string>={}) {
  for(const theme of ['light','dark'] as const) for(const width of [390,1024]) test(sheet.id+' '+theme+' '+width,async t=>{
    const {page,errors}=await mountMotionRegression(t,{entry,stubsByModule:{...stubs,'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}}, {theme,language:'en',viewport:{width,height:800}})
    const dir='.cache/precizie/'+sheet.id+'/'+theme+'-'+width
    await mkdir(dir,{recursive:true})
    try {
      await page.evaluate(()=>{document.documentElement.classList.add('font-codevalanche-system');document.documentElement.dataset.brand='codevalanche'})
      await prepare(page)
      const env=await page.evaluate(async()=>{
        await document.fonts.ready
        const s=getComputedStyle(document.body)
        return {scale:devicePixelRatio,font:s.fontFamily, token:s.getPropertyValue('--cv-space-2'),dark:document.documentElement.classList.contains('dark')}
      })
      assert.equal(env.scale,1); assert.equal(env.dark,theme==='dark'); assert.ok(env.token.trim())
      const cdp=await page.context().newCDPSession(page)
      await cdp.send('DOM.enable'); await cdp.send('CSS.enable')
      const {root}=await cdp.send('DOM.getDocument')
      const {nodeId}=await cdp.send('DOM.querySelector',{nodeId:root.nodeId,selector:sheet.rules.find(r=>r.kind==='full')!.selector})
      const {fonts}=await cdp.send('CSS.getPlatformFontsForNode',{nodeId})
      assert.ok(fonts.some(f=>f.glyphCount>0),'missing rendered font')
      await page.evaluate(async()=>{await Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{})))})
      const first=await measure(page,sheet)
      await page.evaluate(()=>new Promise(requestAnimationFrame))
      const second=await measure(page,sheet)
      await writeFile(dir+'/geometry.json',JSON.stringify({env,fonts,first,second},null,2))
      assert.deepEqual(first,second,'unstable geometry')
      assert.deepEqual(checkRelations(second,sheet),[])
      await keyboard(page)
      assert.deepEqual(errors,[])
    } catch(error) {
      await page.screenshot({path:dir+'/failure.png'})
      throw error
    }
  })
}
