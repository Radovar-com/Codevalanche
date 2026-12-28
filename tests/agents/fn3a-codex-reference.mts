import "../_helpers/codevalancheTestSandboxIsolate.mts"
import { projectCodevalancheHarnessSemanticEvent } from '../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts'
let data=''; for await (const chunk of process.stdin) data+=chunk
const input=JSON.parse(data)
const result=input.map(entry=>{
  if(entry.op==='semantic') return projectCodevalancheHarnessSemanticEvent(entry)
  throw new Error('unknown operation')
})
process.stdout.write(JSON.stringify(result))
