import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type DiskWindow = typeof window & {
  showDisk(mode:string):Promise<void>
  diskReads:number
  diskClears:number
}

test("Disk space keeps every displayed size paired with its own unit in English, mirrored English and Arabic", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheDiskSpaceSection } from "@/app/studio/settings/_components/storage/CodevalancheDiskSpaceSection"
      import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
      import { SETTINGS_CARD_CLASS } from "@/lib/ui/settings-layout-styles"
      const root = createRoot(document.getElementById("root"))
      window.diskReads = 0
      window.diskClears = 0
      // Same three read-only inputs as DiskExample in the gallery.
      const read = async () => {
        window.diskReads++
        return { rows:[
          {id:"undo", bytes:24000000, reclaimableBytes:12000000},
          {id:"journals", bytes:6000000, reclaimableBytes:0},
          {id:"worktrees", bytes:4000000, reclaimableBytes:0},
        ] }
      }
      const clear = async () => { window.diskClears++; throw Error("Read-only fixture") }
      window.showDisk = async mode => {
        const uiLocale = mode.split("-")[0]
        installCodevalancheLocalizationSource(async () => ({settings:{uiLocale,timeFormat:"system"},writable:false}))
        await refreshCodevalancheLocalization({invalidate:true})
        root.render(<main key={mode} data-scene={mode} dir={mode==="en-rtl"?"rtl":undefined} className="p-4 mx-auto" style={{maxWidth:540}}>
          <div className={SETTINGS_CARD_CLASS}><CodevalancheDiskSpaceSection read={read} clear={clear}/></div>
        </main>)
      }
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:560,height:430},theme:"light",language:"en",direction:"ltr",
  })
  page.setDefaultTimeout(6500)
  const problems:string[]=[]
  for(const mode of ["en-ltr","en-rtl","ar-rtl"]) {
    await page.evaluate(mode=>(window as DiskWindow).showDisk(mode),mode)
    const disk=page.locator('[data-scene="'+mode+'"]').getByTestId("codevalanche-disk-space")
    await disk.waitFor()
    const arabic=mode==="ar-rtl"
    assert.equal(await page.locator("html").getAttribute("lang"),arabic?"ar":"en")
    assert.equal(await disk.getAttribute("aria-label"),arabic?"مساحة القرص":"Disk space")
    assert.equal(await disk.evaluate(el=>getComputedStyle(el).direction),mode.slice(-3))
    assert.equal(await disk.getByTestId("disk-space-delete").count(),1)
    await page.evaluate(()=>document.fonts.ready.then(()=>undefined))
    const metrics=await disk.getByTestId("disk-space-size").evaluateAll(rows=>rows.map(row=>{
      // DOM text order cannot tell where an RTL line places the unit. Measure each glyph.
      const walker=document.createTreeWalker(row,NodeFilter.SHOW_TEXT)
      const range=document.createRange()
      let text=""
      const boxes:DOMRect[]=[]
      for(let node=walker.nextNode();node;node=walker.nextNode()){
        const str=node.textContent ?? ""
        for(let i=0;i<str.length;i++){
          if(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(str[i]!)) continue
          range.setStart(node,i)
          range.setEnd(node,i+1)
          text+=str[i]
          boxes.push(range.getBoundingClientRect())
        }
      }
      const portions=Array.from(text.matchAll(/(\p{Nd}+)\s*([\p{L}][\p{L}\p{M}.]*)/gu),match=>{
        const i=match.index!,digits=match[1]!,unit=match[2]!
        const left=boxes[i]!,right=boxes[i+digits.length-1]!
        const mark=boxes[i+match[0].indexOf(unit)]!
        // Arabic words follow a number to its left. A Latin MB follows to the right in every locale.
        const rtl=/\p{Script=Arabic}/u.test(unit)
        const gap=rtl?left.left-mark.right:mark.left-right.right
        const adjacent=gap>=-1 && gap<=parseFloat(getComputedStyle(row).fontSize)
        const aligned=Math.abs(left.top-mark.top)<Math.min(left.height,mark.height)/2
        const amount=digits.replace(/[٠-٩]/gu,d=>String(d.charCodeAt(0)-0x660))
        return {amount,unit,numberX:left.left,unitX:mark.left,gap,ok:adjacent && aligned && left.width>0 && mark.width>0 && left.left<=right.left}
      })
      return {id:row.closest("li")?.getAttribute("data-row"),text,portions}
    }))
    t.diagnostic(JSON.stringify({mode,metrics}))
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/storage-units-"+mode+"-1.png",animations:"disabled"})
    assert.deepEqual(metrics.map(m=>m.id),["undo","journals","worktrees"])
    assert.deepEqual(metrics.map(m=>m.portions.map(p=>p.amount)),[["24","12"],["6"],["4"]])
    if(arabic) assert.match(metrics[0]!.text,/يمكن تحرير/)
    else assert.deepEqual(metrics.map(m=>m.text.replace(/\s+/gu," ")),["24 MB · 12 MB can be freed","6 MB","4 MB"])
    for(const row of metrics) for(const p of row.portions) if(!p.ok) problems.push([mode,row.id,p.amount,p.unit].join(" "))
  }
  assert.deepEqual(await page.evaluate(()=>[(window as DiskWindow).diskReads,(window as DiskWindow).diskClears]),[3,0])
  assert.deepEqual(errors,[])
  assert.deepEqual(problems,[],"amounts and units must be adjacent on the same line in the reading direction of the unit")
})
