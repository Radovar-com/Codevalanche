import test from "node:test"
import assert from "node:assert/strict"
import { CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE as idle, reduceCodevalancheVoiceConversation as step,
  type CodevalancheVoiceConversationEvent as Event, type CodevalancheVoiceConversationState as State } from "../../lib/codevalanche/voice/codevalancheVoiceConversation.ts"

const old = {kind:"reply", replyId:"run:r:assistant", text:"I will change the first module.", canSpeak:true, answer:{runId:"r"}} as const
const next = {...old, replyId:old.replyId+"#voice-2", text:"Here is the explanation.", answer:{runId:"r",takenSteerIds:["s"]}}
const transcript = {kind:"transcribed",text:"Stai puțin! Nu modifica nimic."} as const
const control = {kind:"reply",replyId:"approval",text:"Approval needed.",canSpeak:true} as const
function actions(...events: Event[]) {
  let state: State = {...idle,phase:"transcribing",runActive:true,pendingTranscriptions:1}
  return events.flatMap(event=>{
    const out=step(state,event)
    state=out.state
    return out.effects.map(e=>e.kind==="speak"?e.replyId:e.kind)
  })
}

test("a confirmed interruption retires only overlapping ordinary answers, even when held for a cue",()=>{
  for (const text of ["Stai puțin!", "Wait, explain.", "Attends.", "Stopp!", "Aspetta!", "Espera.", "Espere.", "Стой!", "Dur!", "Tunggu!", "Khoan đã", "انتظر", "रुको", "待って", "잠깐만", "等一下", "請等一下"]) {
    for (const cue of [true,false]) {
      const flow=actions(...(cue?[{kind:"cue-requested"} as const]:[]), old, {...transcript,text}, ...(cue?[{kind:"cue-ended"} as const]:[]), old, next)
      assert.deepEqual(flow,["send",next.replyId],text)
    }
  }
})
test("a late part before an acknowledged redirect stays silent, and the answer after takeover is spoken",()=>{
  const marked={...old,answer:{runId:"r",beforeSteer:"s"}}
  assert.deepEqual(actions(transcript,{kind:"redirect-routed",runId:"r",steerId:"s"},marked,next),["send",next.replyId])
  assert.deepEqual(actions(transcript,{kind:"redirect-routed",runId:"r",steerId:"x"},marked),["send",old.replyId])
})
test("a clarification, an unbound reply and an unrelated run are preserved, including approvals",()=>{
  assert.deepEqual(actions(old,{...transcript,text:"Wait for the result to load."}),["send",old.replyId])
  assert.deepEqual(actions(old,{...transcript,text:"Please also check the cache."}),["send",old.replyId])
  assert.deepEqual(actions(control,old,transcript),["send",control.replyId])
  assert.deepEqual(actions(old,control,transcript),["send",control.replyId])
  const separate={...old,replyId:"run:two:assistant",answer:{runId:"two"}}
  assert.deepEqual(actions(separate,old,transcript),["send",separate.replyId])
})
test("noise, empty input and self-echo retain playback and never cause a send",()=>{
  for(let i=0;i<10;i++){
    const source={...old,replyId:"spoken"+i,text:"Please tell me which file to read."}
    assert.deepEqual(actions(old,{kind:"transcribed",text:source.text,echoSource:source},{kind:"speech-ended"}),[source.replyId,old.replyId])
  }
  assert.deepEqual(actions(old,{kind:"transcribed",text:""}),[old.replyId])
  assert.deepEqual(actions(old,{kind:"transcription-failed"}),[old.replyId])
})
