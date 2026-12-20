import "../_helpers/codevalancheTestSandboxIsolate.mts"
import {mock} from 'node:test'
import {createCodexOutputCoalescer} from '../../lib/desktop/codexOutputCoalescer.ts'
let text='';for await(const chunk of process.stdin)text+=chunk
const results=[]
for(const scenario of JSON.parse(text)){mock.timers.enable({apis:['setTimeout']});const out=[];const batch=createCodexOutputCoalescer({...scenario.config,emit:(method,params)=>out.push({method,params}),onError:error=>{throw error}});let previous=0;for(const action of scenario.actions){mock.timers.tick(action.at-previous);previous=action.at;if(action.op==='flush')batch.flush();else if(action.op==='dispose')batch.dispose();else batch.push(action.method,action.params)}batch.dispose();mock.timers.reset();results.push(out)}
process.stdout.write(JSON.stringify(results))
