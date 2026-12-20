import "../_helpers/codevalancheTestSandboxIsolate.mts"
import { projectCodevalancheHarnessSemanticEvent } from '../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts'
import { readCodexUsage, readContextWindow, readCodexPlanStepsFromItem, classifyCodexItemActivity } from '../../lib/desktop/codexCliRunNotificationProjection.ts'
let data=''; for await (const chunk of process.stdin) data+=chunk
const input=JSON.parse(data)
const result=input.map(entry=>{
  if(entry.op==='semantic') return projectCodevalancheHarnessSemanticEvent(entry)
  if(entry.op==='usage') return readCodexUsage(entry.value)
  if(entry.op==='context') return readContextWindow(entry.value)
  if(entry.op==='plan') return readCodexPlanStepsFromItem(entry.itemType,entry.value)
  if(entry.op==='activity') return classifyCodexItemActivity(entry.itemType,entry.value)
  throw new Error('unknown operation')
})
process.stdout.write(JSON.stringify(result))
