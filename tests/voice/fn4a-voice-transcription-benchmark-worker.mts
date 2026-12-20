/** Retained TS adapter; timings include real HTTP but exclude process/IPC startup. */
import "../_helpers/declareTestRuntime.mts"
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import {createInterface} from "node:readline"
import {createHash} from "node:crypto"
import {performance} from "node:perf_hooks"
import {transcribeWithCodevalancheVoiceOpenAiCompatible} from "../../lib/codevalanche/voice/codevalancheVoiceOpenAiCompatibleTranscriber.ts"
import {createCodevalancheOutboundFetch} from "../../lib/runtime/codevalancheOutboundHttpClient.ts"
const upload=createCodevalancheOutboundFetch("speech_upload")
const prepared=new Map<string,{target:any;input:any;wavSha256:string;preparedAtEpochMs:number}>()
function decode(input:any){return {wav:Uint8Array.from(input.wav),languageTag:input.languageTag,vocabularyHint:input.vocabularyHint,decoding:input.decoding}}
for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
  const request=JSON.parse(line)
  if(request.op==="dispose")break
  if(request.op==="ready"){
    process.stdout.write(JSON.stringify({ok:true,ready:true,pid:process.pid,node:process.version})+"\n");continue
  }
  if(request.op==="prepare"){
    const input=decode(request.input),wavSha256=createHash("sha256").update(input.wav).digest("hex"),preparedAtEpochMs=performance.timeOrigin+performance.now()
    prepared.set(request.id,{target:request.target,input,wavSha256,preparedAtEpochMs})
    process.stdout.write(JSON.stringify({ok:true,prepared:true,id:request.id,pid:process.pid,wavBytes:input.wav.byteLength,wavSha256,preparedAtEpochMs})+"\n");continue
  }
  const item=request.op==="fire"?prepared.get(request.id):{target:request.target,input:decode(request.input)}
  if(!item){process.stdout.write(JSON.stringify({ok:false,error:"Unknown prepared request"})+"\n");continue}
  const controller=new AbortController()
  const input={clip:{wav:item.input.wav,durationMs:1,sampleRate:16000},languageTag:item.input.languageTag,vocabularyHint:item.input.vocabularyHint,decoding:item.input.decoding,signal:controller.signal}
  if(request.op==="cached"){
    const responseBody=Buffer.from(request.responseBody)
    const started=performance.now()
    const result=await transcribeWithCodevalancheVoiceOpenAiCompatible(item.target,input,async(url,init)=>{
        await new Request(url,init).arrayBuffer()
        return new Response(responseBody,{status:200})
    })
    process.stdout.write(JSON.stringify({ok:true,result,elapsedMs:performance.now()-started})+"\n")
    continue
  }
  const fireStartedEpochMs=performance.timeOrigin+performance.now()
  const started=performance.now()
  try{
    let fetchToHeadersMs=0
    const result=await transcribeWithCodevalancheVoiceOpenAiCompatible(item.target,input,async(url,init)=>{
      const started=performance.now();const response=await upload(url,init);fetchToHeadersMs=performance.now()-started;return response
    })
    const elapsedMs=performance.now()-started
    process.stdout.write(JSON.stringify({ok:true,result,elapsedMs,fetchToHeadersMs,pid:process.pid,label:request.label??null,preparedId:request.op==="fire"?request.id:null,fireStartedEpochMs})+"\n")
  }catch(error){process.stdout.write(JSON.stringify({ok:false,error:String(error),elapsedMs:performance.now()-started})+"\n")}
}
