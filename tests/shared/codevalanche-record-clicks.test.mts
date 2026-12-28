import test from "node:test"
import assert from "node:assert/strict"
import { apply, init, undo } from "../../lib/desktop/video/timeline.ts"
import { demoMotion, focusPoint, playbackDemo } from "../../lib/desktop/video/demoMotion.ts"
import { isRecordingOrigin } from "../../app/studio/_components/video/media/recordingOrigin.ts"
import { recordedHistory } from "../../lib/desktop/video/demo.ts"

test("the local transcription adapter recognizes Studio profile hosts",()=>{
  for (const hostname of ["127.1.1.1","127.254.22.50","127.0.0.1","[::1]","localhost"])
    assert.equal(isRecordingOrigin({protocol:"http:", hostname}),true)
  for (const hostname of ["127.1.2.255","127.0.0.2","127.1.2.3.invalid","localhost.test","127.1.2","example.org",""])
    assert.equal(isRecordingOrigin({protocol:"http:",hostname}),false)
  assert.equal(isRecordingOrigin({protocol:"file:",hostname:"localhost"}),false)
})

const demo = { title:"Mix", post:"Privește ce am construit.", zoom:true, clicks:[{timeMs:1000, x:.3, y:.8}] }
const h = apply(init(300_000,"youtube"), [{type:"demo",demo}], "First take")
test("portrait focus holds a real click, glides to the next and resets after a cut",()=>{
  const style={...demo,clicks:[...demo.clicks,{timeMs:2200,x:.9,y:.2}]}
  assert.deepEqual(focusPoint(style,700),{x:.5,y:.5})
  assert.deepEqual(focusPoint(style,1500),{x:.3,y:.8})
  const middle=focusPoint(style,2380)
  assert.ok(Math.abs(middle.x-.6)<1e-8 && Math.abs(middle.y-.5)<1e-8)
  assert.ok(Math.abs(focusPoint(style,7000).x-.9)<1e-8)
  const cut = apply(h,[{type:"cut",startMs:1500,endMs:1900}],"Cut")
  assert.deepEqual(focusPoint(playbackDemo(cut.present)!,2000),{x:.5,y:.5})
})
test("a click near the start of a quiet period preserves the lens and shortens the remaining pause",()=>{
  const take = recordedHistory(30_000,{captions:[],approximate:false,status:"silent",demo},
    [{startMs:1750,endMs:6250}],"Prepare")
  assert.deepEqual(take.present.segments.map(s=>[s.startMs,s.endMs]),[[0,2650],[6100,30000]])
  assert.equal(undo(take).present.segments[0].endMs,30000)
})
test("a removed click cannot zoom another shot, and undo restores the exact source",()=>{
  const edited = apply(h,[{type:"cut", startMs:900,endMs:1100}], "Remove")
  assert.equal(playbackDemo(edited.present)?.clicks.length,0)
  assert.equal(demoMotion(playbackDemo(edited.present)!,1250).zoom,1)
  assert.deepEqual(undo(edited).present.demo,demo)
  assert.ok(demoMotion(playbackDemo(undo(edited).present)!,1250).zoom>1)
})
test("a continuous split keeps the lens, a jump cut ends it",()=>{
  const split = apply(h,[{type:"split", id:"s0",atMs:1150}],"Split")
  assert.ok(demoMotion(playbackDemo(split.present)!,1250).zoom>1)
  const cut = apply(split,[{type:"cut",startMs:1150,endMs:1200}],"Cut")
  assert.equal(demoMotion(playbackDemo(cut.present)!,1250).zoom,1)
  assert.equal(demoMotion(playbackDemo(cut.present)!,1250).waves.length,0)
})
test("invalid clicks or metadata cannot be persisted in an edit",()=>{
  for (const point of [{x:2,y:.5,timeMs:1},{x:.3,y:NaN,timeMs:0},{x:0,y:.5,timeMs:300001},{...demo.clicks[0],href:"secret"}]){
    assert.throws(()=>apply(h,[{type:"demo",demo:{...demo,clicks:[point]}}],"point"))
  }
  assert.throws(()=>apply(h,[{type:"demo",demo:{...demo,title:"line\nbreak"}}],"title"))
  assert.equal(h.revision,1)
})
