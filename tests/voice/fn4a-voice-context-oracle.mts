/** Actual TS execution-context binding against generated test documents only. */
import "../_helpers/declareTestRuntime.mts"
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import {readFileSync,mkdtempSync,mkdirSync,writeFileSync} from "node:fs"
import path from "node:path"
const request=JSON.parse(readFileSync(0,"utf8"))
const sandbox=mkdtempSync(path.resolve("scratchpad/fn4a-dialogue-context-"))
mkdirSync(path.join(sandbox,"voice-dialogue"))
const {resolveCodevalancheVoiceDialogueExecutionContext}=await import("../../lib/codevalanche/voice/codevalancheVoiceDialogueStore.ts")
const results=[]
for(const fixture of request.cases){
  writeFileSync(path.join(sandbox,"voice-dialogue",`${fixture.session.id}.json`),JSON.stringify(fixture.session))
  try{results.push({ok:true,value:await resolveCodevalancheVoiceDialogueExecutionContext(fixture.request,{CODEVALANCHE_DESKTOP_USER_DATA_DIR:sandbox})})}
  catch(error){results.push({ok:false,error:(error as Error).message})}
}
process.stdout.write(JSON.stringify(results))
