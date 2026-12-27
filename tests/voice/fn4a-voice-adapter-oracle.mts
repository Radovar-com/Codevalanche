/** Real TS protocol/parser oracle. I/O is injected; all ambient paths are test paths. */
import "../_helpers/declareTestRuntime.mts"
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import {readFileSync} from "node:fs"
import path from "node:path"
const request=JSON.parse(readFileSync(0,"utf8"))
process.env.NODE_ENV="test"
process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR=path.resolve("scratchpad/fn4a-voice-test-profile")
process.env.CODEVALANCHE_WORKSPACE_ROOT=path.resolve("scratchpad/fn4a-voice-test-workspaces")
process.env.CODEVALANCHE_WORKSPACE_GIT_INIT="0"
let result:unknown
if(request.op==="transcribe"){
  const {transcribeWithCodevalancheVoiceOpenAiCompatible}=await import("../../lib/codevalanche/voice/codevalancheVoiceOpenAiCompatibleTranscriber.ts")
  const controller=new AbortController()
  if(request.cancelled)controller.abort()
  let captured:unknown=null
  try{
    const value=await transcribeWithCodevalancheVoiceOpenAiCompatible(request.target,{
      clip:{wav:Uint8Array.from(request.input.wav),durationMs:1,sampleRate:16000},languageTag:request.input.languageTag,vocabularyHint:request.input.vocabularyHint,decoding:request.input.decoding,signal:controller.signal,
    },async(url,init)=>{
      if(request.realHttp)return fetch(url,init)
      const form=init!.body as FormData
      const serialized=new Request(url,{method:"POST",body:form})
      const contentType=serialized.headers.get("content-type")!
      captured={url,method:init!.method,headers:init!.headers??[],redirect:init!.redirect,boundary:contentType.split("boundary=")[1],body:Array.from(new Uint8Array(await serialized.arrayBuffer())),parts:await Promise.all(Array.from(form.entries()).map(async([name,value])=>typeof value==="string"?{name,value}:{name,filename:value.name,contentType:value.type,data:Array.from(new Uint8Array(await value.arrayBuffer()))}))}
      if(request.transportFailure)throw Object.assign(new Error("fixture"),{name:request.transportFailure==="Aborted"?"AbortError":"TypeError"})
      if(request.cancelDuringResponse)controller.abort()
      return new Response(request.responseBody??"{}",{status:request.status??200})
    })
    result={ok:true,result:value,captured}
  }catch(error){const typed=error as Error&{kind?:string;status?:number|null};result={ok:false,error:{kind:typed.kind,status:typed.status,message:typed.message},captured}}
}else if(request.op==="join"){
  const {joinCodevalancheVoiceTranscriptLines}=await import("../../lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts")
  result=joinCodevalancheVoiceTranscriptLines(request.text)
}else if(request.op==="dialogue"){
  const api=await import("../../lib/codevalanche/voice/codevalancheVoiceDialogueController.ts")
  const original=Date.now
  Date.now=()=>request.nowMs??1000
  try{
    result=request.cases.map((item:{raw?:string;proposed?:"none"|"submit"|"steer"|"cancel";text?:string;pending?:{targetRunId:string;expiresAt:string};targetRunId?:string})=>{
      try{
        if(item.raw!==undefined)return {ok:true,value:api.parseVoiceDialogueDecision(item.raw)}
        return {ok:true,value:api.authorizeVoiceDialogueAction(item.proposed!,item.text!,item.pending??null,item.targetRunId??null,{untrustedText:"cancel all work"})}
      }catch(error){return {ok:false,error:(error as Error).message}}
    })
  }finally{Date.now=original}
}else if(request.op==="speech"){
  const {prepareCodevalancheVoiceSpeechText}=await import("../../lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts")
  result=request.cases.map((item:{markdown:string;maxChars:number})=>prepareCodevalancheVoiceSpeechText(item.markdown,{maxChars:item.maxChars}))
}else throw new Error("unknown adapter oracle operation")
process.stdout.write(JSON.stringify(result))
