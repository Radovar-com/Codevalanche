import test from "node:test"
import assert from "node:assert/strict"
import { cameraMoving, focusPoint, playbackDemo, demoBackdrops, captionPresets } from "../../lib/desktop/video/demoMotion.ts"
import { apply, init, undo, readDemo } from "../../lib/desktop/video/timeline.ts"
import { formatSrt, mountedCaptions, parseSrt } from "../../lib/desktop/video/captions.ts"

const click={x:.2,y:.8,timeMs:200,path:[{dt:2000,x:.9,y:.1}]}
const demo={title:"Preview",zoom:true,clicks:[click]}
test("follow the sampled cursor only inside an uninterrupted shot",()=>{
  const edited=apply(init(5000,"tiktok"),[{type:"demo",demo}],"Edit")
  const visible=playbackDemo(edited.present)!
  assert.equal(cameraMoving(visible,2380,true),true)
  assert.equal(cameraMoving(visible,2380,false),false)
  assert.equal(cameraMoving(visible,2590,true),false)
  assert.ok(Math.abs(focusPoint(visible,2380).x-.55)<.001)
  assert.ok(Math.abs(focusPoint(visible,2900).x-.9)<.001)
  const cut=apply(edited,[{type:"cut",startMs:1500,endMs:2000}],"Cut")
  assert.deepEqual(focusPoint(playbackDemo(cut.present)!,2380),{x:.5,y:.5})
  assert.deepEqual(undo(cut).present.demo,demo)
})
test("reject cursor metadata, stale samples, out of range values and unsupported styles",()=>{
  const path=click.path[0]
  for(const sample of [{...path,url:"test"},{...path,x:-.1},{...path,dt:0},{...path,dt:5000}])
    assert.throws(()=>readDemo({...demo,clicks:[{...click,path:[sample]}]},5000))
  assert.throws(()=>readDemo({...demo,clicks:[click,{x:.1,y:.3,timeMs:2000}]},5000))
  assert.throws(()=>readDemo({...demo,background:"toString"},5000))
  assert.throws(()=>readDemo({...demo,preset:"Custom"},5000))
  for(const background of Object.keys(demoBackdrops))for(const preset of captionPresets){
    const style={...demo,background,preset}
    assert.deepEqual(readDemo(style,5000),style)
  }
})
test("SRT reflects speech edits and preserves punctuation and subsecond timing after Undo",()=>{
  const cues=[{startMs:0,endMs:1400,text:"Tai."},{startMs:61301,endMs:64709,text:"Păstrez! 日本"}]
  const h=apply(init(70000,"youtube"),[{type:"captions",captions:cues}],"Captions")
  const after=apply(h,[{type:"cut",startMs:0,endMs:1400}],"Remove")
  const text=formatSrt(mountedCaptions(after.present))
  assert.ok(!text.includes("Tai."))
  assert.ok(text.includes("00:00:59,901 --> 00:01:03,309"))
  assert.deepEqual(parseSrt("\uFEFF"+formatSrt(mountedCaptions(undo(after).present))),cues)
})
