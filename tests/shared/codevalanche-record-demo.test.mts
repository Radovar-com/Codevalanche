import assert from "node:assert/strict"
import test from "node:test"
import { apply, init, duration, undo, redo, restoreHistory, serializeHistory } from "../../lib/desktop/video/model.ts"
import { asTranscript, recordedHistory, removePhrase } from "../../lib/desktop/video/demo.ts"
import { mountedCaptions, readCaptions } from "../../lib/desktop/video/captions.ts"

const first = { startMs:100, endMs:900, text:"Open it.", words:[
  { startMs:100, endMs:450, text:"Open" }, { startMs:490, endMs:900, text:"it." }
] }
const second = { startMs:3000, endMs:3900, text:"Now show progress." }
const take = { ...asTranscript([first,second],5000), status:"ready" as const }
const history = recordedHistory(5000, take, [{startMs:1000,endMs:3000},{startMs:3100,endMs:4900}], "Demo")

test("a demo prepares both formats, cuts only speech-free holds, and remains undoable", () => {
  assert.deepEqual(history.present.variants.map(item=>item.platform),["youtube","tiktok"])
  assert.equal(duration(history.present),3300)
  assert.equal(history.past.length,1)
  assert.equal(duration(undo(history).present),5000)
  const [before,after] = mountedCaptions(history.present)
  assert.deepEqual(before,first)
  assert.equal(after.startMs,1300)
  assert.equal(after.words?.[0].startMs,1300)
  assert.equal(after.words?.at(-1)?.endMs,2200)
  assert.equal(take.approximate,true)
  assert.equal(asTranscript([first],5000).approximate,false)
})

test("one undo restores picture, spoken words and their timing after a transcript cut", () => {
  const cue = mountedCaptions(history.present)[1]
  const result = removePhrase(history,cue,"Delete")
  assert.equal(duration(result.present),2400)
  assert.deepEqual(mountedCaptions(result.present),[first])
  assert.deepEqual(undo(result).present,history.present)
  assert.deepEqual(redo(undo(result)).present,result.present)
  assert.deepEqual(restoreHistory(serializeHistory(result),5000).past, result.past)
})

test("a phrase spanning a split maps back to the original source exactly once",()=>{
  const edited = apply(init(5000,"youtube"),[
    {type:"captions",captions:[first]}, {type:"split",id:"s0",atMs:300}
  ],"Setup")
  const [cue] = mountedCaptions(edited.present)
  assert.deepEqual(cue,first)
  const result = removePhrase(edited,cue,"Delete")
  assert.equal(duration(result.present),4200)
  assert.equal(mountedCaptions(result.present).length,0)
  assert.deepEqual(undo(result).present,edited.present)
})

test("removing all video, creating a zero-frame piece, or injecting bad word times is rejected",()=>{
  const original=init(5000,"youtube")
  assert.throws(()=>removePhrase(original,{startMs:0,endMs:5000,text:"all"},"Delete"))
  assert.throws(()=>removePhrase(original,{startMs:1,endMs:2500,text:"small"},"Delete"))
  assert.throws(()=>readCaptions([{...first,words:[{startMs:90,endMs:900,text:first.text}]}],5000))
  assert.throws(()=>readCaptions([{...first,words:[{startMs:100,endMs:900,text:"unrelated"}]}],5000))
  assert.deepEqual(original.present.segments,[{startMs:0,endMs:5000,id:"s0"}])
})

test("a recording without speech keeps its entire duration when there is no confident pause",()=>{
  const h=recordedHistory(7000,{captions:[],approximate:false,status:"silent"},[],"Silent")
  assert.equal(duration(h.present),7000)
  assert.equal(h.present.captions,undefined)
})
