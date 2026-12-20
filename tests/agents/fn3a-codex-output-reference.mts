import "../_helpers/codevalancheTestSandboxIsolate.mts"
import {mock} from 'node:test'
import {createCodexRunOutputCoalescer} from '../../lib/desktop/codexCliRunOutputCoalescer.ts'
let text='';for await(const chunk of process.stdin)text+=chunk
const results=[]
for(const scenario of JSON.parse(text)){mock.timers.enable({apis:['setTimeout']});const events=[];const answer={text:'',itemId:null};const batch=createCodexRunOutputCoalescer({knownSecrets:scenario.known??[],streamedAnswer:answer,onEvidence(){},onError:error=>{throw error},storeGeneratedImage:()=>scenario.store??({ok:false,reason:'not_configured'}),emit:{started(){},stdout:text=>events.push({kind:'stdout',text}),stderr(){},evidence:entry=>events.push({kind:'evidence',entry}),approvalRequested(){},exited(){}}});let now=0;for(const action of scenario.actions){mock.timers.tick((action.at??now)-now);now=action.at??now;batch.push(action.method,action.params);if(action.flush)batch.flush()}batch.finish();const safe=batch.safeAnswer();batch.dispose();mock.timers.reset();results.push({events,raw:answer.text,safe})}
process.stdout.write(JSON.stringify(results))
