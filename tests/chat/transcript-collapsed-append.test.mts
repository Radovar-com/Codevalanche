import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Count visited host rows in a changed React subtree, as in astra118-chat-performance.
// Timing is diagnostic only. The regression gate is work done plus exact DOM content.
test("a single message changes only a bounded part of the collapsed transcript", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { flushSync } from "react-dom"
      import { CodevalancheStudioTranscriptCollapsedHistory as History } from "@/app/studio/_components/transcript/CodevalancheStudioTranscriptCollapsedHistory"
      import { resolveCodevalancheTranscriptWindow, splitCodevalancheTranscriptTurns } from "@/app/studio/_components/transcript/visibleWindow.ts"
      const root = createRoot(document.querySelector("main"))
      const noop = () => {}
      window.renderHistory = (rows, key) => {
        const window = resolveCodevalancheTranscriptWindow({ totalTurns:rows.length, extendedBy:0 })
        const {collapsed} = splitCodevalancheTranscriptTurns(rows,window)
        flushSync(() => root.render(<History key={key} turns={collapsed.map(row=>({...row}))} onShowEarlier={noop} onShowAll={noop} />))
      }
    `,
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  })
  const browser = await chromium.launch({ headless:true, args:["--disable-gpu"] })
  t.after(() => browser.close())
  const changes:number[]=[]
  for (const count of [300,1000]) {
    const page = await browser.newPage()
    await page.setContent('<main style="position:relative;top:2000px"></main>')
    await page.addScriptTag({content:`
      window.visits = 0
      function walk(parent) {
        for (let child=parent.child;child;child=child.sibling) {
          if (child.memoizedProps?.["data-collapsed-turn-id"] !== undefined) window.visits++
          if (!child.alternate || child.child!==child.alternate.child) walk(child)
        }
      }
      window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        supportsFiber:true,renderers:new Map(),inject(){return 1},checkDCE(){},onCommitFiberUnmount(){},onPostCommitFiberRoot(){},
        onScheduleFiberRoot(){},onCommitFiberRoot(id,root){if(window.countRows)walk(root.current)}
      }
    `})
    await page.addScriptTag({content:script})
    const sample = await page.evaluate(n=>{
      const g = window as any
      const row = (i:number) => ({id:"m"+i,role:i%2?"assistant":"user",title:"Title "+i,body:"Body "+i+" 🌍\n"+"Abc ".repeat(80)})
      const rows = Array.from({length:n},(_,i)=>row(i))
      const next = [...rows,row(n)]
      const revised = next.map((r,i)=>i===125?{...r,title:"Edited",body:"Updated",role:"user"}:r)
      const older = [...Array.from({length:13},(_,i)=>row(i-13)),...revised]
      const check = (list:typeof rows, key="a") => {
        g.visits=0
        g.renderHistory(list,key)
        const region = document.querySelector('[data-testid="studio-transcript-collapsed-text"]')!
        const head = list.slice(0,-40)
        if(region.getAttribute("role")!=="region" || !region.getAttribute("aria-label") || region.childElementCount!==head.length ||
           !head.every((r,i)=>{
             const el=region.children[i] as HTMLElement
             return el.dataset.collapsedTurnId===r.id && el.dataset.collapsedTurnRole===r.role && el.textContent===r.title+"\n"+r.body+"\n"
           })) throw Error("history mismatch")
        return g.visits as number
      }
      g.countRows=true
      check(rows)
      check(rows,"b")
      const remount=check(rows)
      const identical=check(rows)
      const anchor=document.querySelector('[data-collapsed-turn-id="m101"]')!
      const selection=getSelection()!
      selection.selectAllChildren(anchor)
      const original=selection.toString()
      const append=check(next)
      const edit=check(revised)
      const prepend=check(older)
      const stable=anchor.isConnected && !!original && selection.toString()===original
      const shrink=check(revised)
      // A mounted surface may receive a different conversation without remounting.
      const other = rows.map(r=>({...r,id:"other-"+r.id,body:r.body+" other"}))
      check(other)
      const otherAnchor=document.querySelector('[data-collapsed-turn-id="other-m95"]')!
      selection.selectAllChildren(otherAnchor)
      const selected=selection.toString()
      check([row(-1),...other])
      const switched=otherAnchor.isConnected && !!selected && selection.toString()===selected
      g.countRows=false
      const samples={same:[] as number[],append:[] as number[],remount:[] as number[]}
      for(let i=0;i<27;i++){
        g.renderHistory(rows,"a")
        const s=performance.now()
        g.renderHistory(rows,"a")
        const a=performance.now()
        g.renderHistory(next,"a")
        const b=performance.now()
        g.renderHistory(rows,"b")
        const c=performance.now()
        if(i>=6){samples.same.push(a-s);samples.append.push(b-a);samples.remount.push(c-b)}
      }
      const median=(values:number[])=>Number(values.sort((a,b)=>a-b)[10]!.toFixed(3))
      return {n,remount,identical,append,edit,prepend,shrink,stable,switched,ms:{same:median(samples.same),append:median(samples.append),remount:median(samples.remount)}}
    },count)
    t.diagnostic(JSON.stringify(sample))
    await page.close()
    assert.equal(sample.remount,count-40)
    assert.equal(sample.identical,0)
    assert(sample.stable,"selection must survive append, edit elsewhere and loading an older page")
    assert(sample.switched,"loading an older page must preserve the selection in the replacement conversation")
    changes.push(sample.append,sample.edit,sample.prepend,sample.shrink)
  }
  assert(changes.every(value=>value<=32),"a single change must not rebuild the whole history")
})
