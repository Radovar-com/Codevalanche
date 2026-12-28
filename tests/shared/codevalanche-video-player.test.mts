import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { effectiveSound, firstSubFrame, renderPlan } from "../../lib/desktop/video/renderPlan.ts"
import { defaultVariant, type Montage } from "../../lib/desktop/video/model.ts"
import { geometry } from "../../lib/desktop/video/geometry.ts"
import { draw, locate, localTime, size } from "../../app/studio/_components/video/player.ts"
import { mixGain } from "../../app/studio/_components/video/render.ts"

const portrait = defaultVariant("tiktok")
const wide = defaultVariant("youtube")
const fixture = JSON.parse(readFileSync(new URL("../fixtures/video/render-v1.json",import.meta.url),"utf8"))
const m: Montage = {
  segments: [{ id:"s5000", startMs:5000, endMs:8000 },{ id:"s0", startMs:0, endMs:2000 }],
  variants: [portrait,wide],
  captions: [{startMs:1500,endMs:2000,text:"Bună!"}],
  sound: {gain:.5,fadeInMs:1000,fadeOutMs:2000},
}

test("source ↔ timeline round trip after reorder including the exact cut",()=>{
  for (const t of [0,1,1000,2999,3000,3001,4999]) assert.equal(localTime(m,locate(m,t).sourceMs),t)
  assert.equal(locate(m,3000).sourceMs,0)
  assert.equal(locate(m,5000).sourceMs,1999)
  assert.equal(localTime(m,2000),null)
})

test("word captions avoid a lower lens for the whole cue, including after a cut", () => {
  const word = { startMs:1000, endMs:3000, text:"Rezultatul" }
  const cue = { ...word, words:[word] }
  const click = { timeMs:6500, x:.5, y:.82 }
  const style = { title:"", clicks:[click], zoom:true }
  // Measure just the text layer without drawing a source frame in Node.
  const video = { videoWidth:1280, videoHeight:0, readyState:2 } as HTMLVideoElement
  function row(t:number, demo=style, variant=wide) {
    let position = NaN
    const canvas = { ...size(variant), getContext:()=>ctx } as unknown as HTMLCanvasElement
    const noop = () => {}
    const ctx = { canvas, save:noop, restore:noop, beginPath:noop, roundRect:noop, fill:noop,
      measureText:()=>({width:200}), fillText:(_:string,_x:number,y:number)=>{ position = y / canvas.height } }
    draw(canvas,video,{...variant,mode:"fit"},cue,t,demo,t+5000)
    return position
  }
  assert.ok(row(1000) < .3)
  assert.equal(row(1000),row(2999))
  assert.ok(row(2000,{...style, zoom:false}) > .7)
  assert.ok(row(2000,{...style, clicks:[{...click,y:.2}]}) > .7)
  assert.ok(row(2000,{...style, clicks:[{...click,timeMs:8000}]}) > .7)
  assert.ok(row(2000,style,portrait) > .65)
})
test("vertical to wide preserves aspect and anchors crop to either edge",()=>{
  const {width:w,height:h}=size(wide)
  const fit=geometry(270,480,w,h,wide)
  assert.equal(fit.x,(w-fit.w)/2)
  assert.equal(fit.h,h)
  assert.equal(fit.w/fit.h,270/480)
  for(const p of [0,.5,1]){
    const fill=geometry(270,480,w,h,{...wide,mode:"fill",position:p})
    assert.equal(fill.y,(h-fill.h)*p)
    assert.equal(fill.w,w)
  }
})
test("global volume and fades are continuous across a cut and adapt to trims",()=>{
  assert.equal(mixGain(m,500),.25)
  assert.equal(mixGain(m,3000),.5)
  assert.equal(mixGain(m,4000),.25)
  const short={...m,segments:[{id:"s0",startMs:0,endMs:1500}]}
  assert.equal(mixGain(short,250),.25)
  assert.equal(mixGain(short,500),.5)
  assert.equal(mixGain(short,1000),.25)
})
test("Render plan v1 rejects pieces of zero frames",()=>{
  assert.deepEqual(renderPlan(m,portrait),fixture.valid)
  assert.equal(firstSubFrame(fixture.subFrame.segments),0)
  assert.equal(firstSubFrame([{startMs:0,endMs:33},{startMs:33,endMs:50}]),1)
  assert.equal(firstSubFrame([{startMs:0,endMs:33},{startMs:33,endMs:51}]),-1)
  assert.throws(()=>renderPlan({...m,segments:fixture.subFrame.segments},portrait),/sub_frame/)
  assert.equal(firstSubFrame([{startMs:0,endMs:19},{startMs:19,endMs:38}]),1)
  assert.equal(firstSubFrame([{startMs:0,endMs:19},{startMs:19,endMs:57}]),-1)
  assert.deepEqual(effectiveSound(1200,{gain:.75,fadeInMs:1000,fadeOutMs:2000}),{gain:.75,fadeInMs:400,fadeOutMs:800})
})
