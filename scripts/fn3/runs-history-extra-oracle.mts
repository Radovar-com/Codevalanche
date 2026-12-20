// FN-3 worker B: history rows, running work and the projection redaction over
// the shapes the shared projections oracle does not reach (native Codex
// verification, native command evidence, redacted diff paths, Codex / ZCode /
// Gemini subagents, plans, cancellation, liveness and ordering).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
assert.ok(process.env.FN3_TEST_ROOT&&path.isAbsolute(process.env.FN3_TEST_ROOT),'FN3_TEST_ROOT required')
const {replayCodevalancheAgentRun}=await import('../../lib/agent/codevalancheAgentPlatformKernel.ts')
const {buildCodevalancheAgentStudioRunHistoryRow}=await import('../../lib/agent/codevalancheAgentStudioRunHistory.ts')
const {buildCodevalancheAgentRunningWork}=await import('../../lib/agent/codevalancheAgentRunningWork.ts')
const {redactCodevalancheAgentStudioProjectionText}=await import('../../lib/agent/codevalancheAgentStudioProjectionRedaction.ts')
const {formatCodevalancheAgentPlanEnvelope}=await import('../../lib/agent/codevalancheAgentPlanEnvelope.ts')
const {formatCodevalancheAgentChildActivityEnvelope}=await import('../../lib/agent/codevalancheAgentChildActivityEnvelope.ts')
const f=JSON.parse(fs.readFileSync('tests/fixtures/fn3-agent-runtime/runs-http-node.json','utf8'))
const now=f.now
const base=f.scenarios[0].events[0]
const sha=(s:string)=>createHash('sha256').update(s,'utf8').digest('hex')
type Ev=[string,any]
const runEvents=(runId:string,startPatch:any,transitions:Ev[],ts=now)=>{
  const start=structuredClone(base);start.runId=runId;start.ts=ts;Object.assign(start.payload,startPatch)
  return [start,...transitions.map(([kind,payload],i)=>({v:1,runId,seq:i+2,ts,kind,payloadV:1,payload}))]
}
const X=['tool_fixture','external_agent.run','external-agent'] as const
const ids={toolCallId:X[0],capabilityId:X[1],providerId:X[2]}
const diff='diff --git a/src/main.rs b/src/main.rs\n--- a/src/main.rs\n+++ b/src/main.rs\n@@ -1 +1 @@\n-old\n+new\n'
const semantic=(eventType:string,item:any)=>JSON.stringify({schema:'codevalanche.harness_semantic_event.v1',harnessId:'codex',eventType,raw:{item}})
const evidence=(content:string,extra:any={})=>['evidence.added',{kind:'stream_json',...ids,content,...extra}] as Ev
const fileChange=(id:string,p='src/main.rs')=>evidence(semantic('item/completed',{id,type:'fileChange',status:'completed',changes:[{path:p,kind:'update'}]}))
const command=(id:string,cmd:string,exitCode:number)=>evidence(semantic('item/completed',{id,type:'commandExecution',command:cmd,status:exitCode===0?'completed':'failed',exitCode}))
const request=(input:any={})=>['tool.requested',{...ids,input:{prompt:'Change a file',...input},cancelPolicy:'boundary_only'}] as Ev
const resolved=(output:any)=>['tool.resolved',{...ids,output}] as Ev
const withDiff=(extra:any={})=>({worktreePath:'/fixture',diffArtifact:{artifactId:'diff_fixture',format:'unified_diff',content:diff},...extra})
const codexEngine={engine:{selectedModelId:'gpt-fixture',source:'fixture',modelChoice:{harnessId:'codex'}}}
const permission={contractId:'codex',value:'workspace-write',native:{permissions:'workspace-write'}}
const powershell='"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "cargo test"'
const scenes:{name:string,events:any[],workers?:string[]}[]=[]
const add=(name:string,events:any[],workers?:string[])=>scenes.push({name,events,workers})
add('native-verified',runEvents('run_fixture',{},[request({verificationCommand:'cargo test'}),fileChange('fc1'),command('ce1','cargo test',0),resolved(withDiff())]))
add('native-verified-powershell',runEvents('run_fixture',{},[request({verificationCommand:'cargo test'}),fileChange('fc1'),command('ce1',powershell,0),resolved(withDiff())]))
add('native-command-failed',runEvents('run_fixture',{},[request({verificationCommand:'cargo test'}),fileChange('fc1'),command('ce1','cargo test',1),resolved(withDiff())]))
add('native-command-before-change',runEvents('run_fixture',{},[request({verificationCommand:'cargo test'}),command('ce1','cargo test',0),fileChange('fc1'),resolved(withDiff())]))
add('native-path-mismatch',runEvents('run_fixture',{},[request({verificationCommand:'cargo test'}),fileChange('fc1','src/other.rs'),command('ce1','cargo test',0),resolved(withDiff())]))
add('native-duplicate-item',runEvents('run_fixture',{},[request({verificationCommand:'cargo test'}),fileChange('fc1'),fileChange('fc1'),command('ce1','cargo test',0),resolved(withDiff())]))
const noChanges={diffArtifact:{format:'unified_diff',content:''}}
const observation={format:'codevalanche.native_workspace_observation.v1',artifactId:'native-observation:run_fixture',workspaceId:'workspace_fixture',executionMode:permission,diffSha256:null,changedPaths:[],status:'no_changes'}
add('native-evidence-observation',runEvents('run_fixture',codexEngine,[request({nativePermission:permission}),command('ce1','npm test',0),command('ce2','npm run lint',2),resolved({...noChanges,workspaceMutationAudit:observation}),['run.finished',{reason:'completed'}]]))
add('native-evidence-mode-mismatch',runEvents('run_fixture',codexEngine,[request({nativePermission:{...permission,value:'read-only',native:{permissions:'read-only'}}}),command('ce1','npm test',0),resolved({...noChanges,workspaceMutationAudit:observation}),['run.finished',{reason:'completed'}]]))
add('native-evidence-direct',runEvents('run_fixture',{},[request(),command('ce1','npm test',0),resolved({workspaceMutationAudit:{format:'codevalanche.direct_workspace.mutation_audit.v1',artifactId:'direct-workspace:run_fixture',diffSha256:null,changedPaths:[],status:'no_changes'}}),['run.finished',{reason:'completed'}]]))
add('native-evidence-direct-wrong-artifact',runEvents('run_fixture',{},[request(),command('ce1','npm test',0),resolved({workspaceMutationAudit:{format:'codevalanche.direct_workspace.mutation_audit.v1',artifactId:'direct-workspace:other',diffSha256:null,changedPaths:[],status:'no_changes'}}),['run.finished',{reason:'completed'}]]))
const preview=diff
add('native-evidence-direct-preview',runEvents('run_fixture',{},[request(),command('ce1','npm test',0),resolved({workspaceMutationAudit:{format:'codevalanche.direct_workspace.mutation_audit.v1',artifactId:'direct-workspace:run_fixture',diffSha256:sha(preview),changedPaths:['src/main.rs'],status:'captured',unifiedDiffPreview:preview,unifiedDiffPreviewSha256:sha(preview),previewTruncated:false,addedLineCount:1,deletedLineCount:1}}),['run.finished',{reason:'completed'}]]))
add('native-evidence-direct-bad-preview',runEvents('run_fixture',{},[request(),command('ce1','npm test',0),resolved({workspaceMutationAudit:{format:'codevalanche.direct_workspace.mutation_audit.v1',artifactId:'direct-workspace:run_fixture',diffSha256:sha(preview),changedPaths:['src/main.rs'],status:'captured',unifiedDiffPreview:preview,unifiedDiffPreviewSha256:sha(preview),previewTruncated:false,addedLineCount:2,deletedLineCount:1}}),['run.finished',{reason:'completed'}]]))
add('redacted-diff-paths',runEvents('run_fixture',{},[request(),resolved(withDiff({diffArtifact:{format:'unified_diff',content:'',omittedCreatedPaths:['TOKEN=supersecret1.txt','TOKEN=supersecret2.txt','plain.txt']}}))]))
const stdout=(chunk:string)=>['tool.stdout',{toolCallId:X[0],chunk}] as Ev
const codexLine=(eventType:string,item:any)=>semantic(eventType,item)+'\n'
add('codex-subagents',runEvents('run_fixture',codexEngine,[request(),
  stdout(codexLine('item/started',{type:'collabAgentToolCall',id:'c1',tool:'spawnAgent',receiverThreadIds:['thread_a','thread_b'],prompt:'Look'})),
  stdout(codexLine('item/completed',{type:'subAgentActivity',agentThreadId:'thread_b',agentPath:'root/reviewer',kind:'completed'})),
  stdout(codexLine('item/completed',{type:'subAgentActivity',agentThreadId:'thread_root',agentPath:'root',kind:'started'})),
  stdout(codexLine('item/completed',{type:'collabAgentToolCall',id:'c2',tool:'wait',agentsStates:{thread_c:{status:'running'},thread_d:{status:'errored',message:'boom'}}})),
]))
const zcode=(type:string,payload:any)=>evidence(JSON.stringify({harnessId:'zcode',type,payload}))
const zEngine={engine:{selectedModelId:'glm-fixture',source:'fixture',modelChoice:{harnessId:'zcode'}}}
add('zcode-subagents',runEvents('run_fixture',zEngine,[request(),
  zcode('tool.updated',{kind:'scheduled',toolCallId:'agent_1',toolName:'Agent',input:{description:'Explore'}}),
  zcode('tool.updated',{kind:'scheduled',toolCallId:'agent_2',toolName:'agent',input:{description:'Review'}}),
  zcode('tool.updated',{kind:'result',toolCallId:'agent_2',result:{success:true,content:'done'}}),
  zcode('tool.updated',{kind:'scheduled',toolCallId:'step_1',toolName:'Read',source:'subagent',parentToolCallId:'agent_3',childToolCallId:'step_1'}),
  zcode('tool.updated',{kind:'scheduled',toolCallId:'plain',toolName:'Read'}),
]))
const gEngine={engine:{selectedModelId:'gemini-fixture',source:'fixture',modelChoice:{harnessId:'gemini-cli'}}}
const g1=JSON.stringify({type:'tool_use',tool_name:'invoke_agent',tool_id:'g1',parameters:{agent_name:'scout',prompt:'go'}})
const g2=JSON.stringify({type:'tool_use',tool_name:'invoke_agent',tool_id:'g2',parameters:{agent_name:'scout'}})
add('gemini-subagents',runEvents('run_fixture',gEngine,[request(),
  stdout(g1.slice(0,20)),stdout(g1.slice(20)+'\n'+g2+'\n'),
  stdout(JSON.stringify({type:'tool_result',tool_id:'g1',status:'success',output:'ok'})+'\n'),
]))
add('evidence-envelopes-ignored-for-claude',runEvents('run_fixture',{engine:{selectedModelId:'claude-fixture',source:'fixture',modelChoice:{harnessId:'claude-code'}}},[request(),
  evidence(formatCodevalancheAgentChildActivityEnvelope({source:'claude_cli',childId:'child_e',parentChildId:null,label:'Evidence child',role:null,status:'working'}),{stdoutLine:true}),
  stdout(formatCodevalancheAgentChildActivityEnvelope({source:'claude_cli',childId:'child_s',parentChildId:null,label:'Stdout child',role:null,status:'working'})),
]))
add('evidence-envelopes-read-without-harness',runEvents('run_fixture',{},[request(),
  evidence(formatCodevalancheAgentChildActivityEnvelope({source:'codex_app_server',childId:' child_e ',parentChildId:null,label:'Evidence child',role:null,status:'working'}),{stdoutLine:true}),
  stdout(formatCodevalancheAgentChildActivityEnvelope({source:'claude_cli',childId:'child_e',parentChildId:null,label:'Again',role:'r',status:'stopped'})),
  stdout('{"format":"codevalanche.child_activity.v1","source":"zcode","childId":"x","parentChildId":null,"label":"bad source","role":null,"status":"working"}\n'),
]))
add('plan-redacted',runEvents('run_fixture',{},[request(),
  stdout(formatCodevalancheAgentPlanEnvelope({source:'claude_cli',planId:'plan',steps:[{id:'a',title:'  Set API_KEY=abc123secret  ',state:'in_progress'},{id:'b',title:'Ship',state:'pending'}],currentStepId:'a',activity:{kind:'tool',target:'TOKEN=hunter2value',toolName:'Bash'},updatedAt:now})),
  ['approval.requested',{approvalId:'approval_TOKEN=abc',toolCallId:X[0],scope:'fs.write',grant:'ask',boundary:'run'}],
]))
add('plan-invalid-keeps-previous',runEvents('run_fixture',{},[request(),
  stdout(formatCodevalancheAgentPlanEnvelope({source:'claude_cli',planId:'plan',steps:[{id:'a',title:'First',state:'in_progress'}],currentStepId:'a',activity:null,updatedAt:now})),
  stdout(JSON.stringify({format:'codevalanche.agent_plan.v1',source:'claude_cli',planId:'plan',steps:[{id:'a',title:'Second',state:'done'}],currentStepId:'missing',activity:null,updatedAt:now})+'\n'),
]))
add('plan-progress',runEvents('run_fixture',{},[request(),
  stdout(formatCodevalancheAgentPlanEnvelope({source:'codex_app_server',planId:'plan',steps:[{id:'a',title:'Read',state:'done'},{id:'b',title:'Edit',state:'done'},{id:'c',title:'Test',state:'in_progress'},{id:'d',title:'Ship',state:'pending'}],currentStepId:'c',activity:null,updatedAt:now})),
]))
add('plan-empty',runEvents('run_fixture',{},[request(),
  stdout(formatCodevalancheAgentPlanEnvelope({source:'claude_cli',planId:'plan',steps:[],currentStepId:null,activity:null,updatedAt:now})),
]))
add('cancel-requested',runEvents('run_fixture',{},[request(),['run.cancel.requested',{reason:'user_requested'}]]))
const older='2026-10-29T08:00:00.000Z'
add('ordering-and-liveness',[
  ...runEvents('run_c',{},[request()]),
  ...runEvents('run_b',{},[request()],older),
  ...runEvents('run_a',{},[request(),['approval.requested',{approvalId:'remote_x',scope:'remote.execute',grant:'ask',boundary:'run'}]]),
  ...runEvents('run_d',{},[request(),['run.finished',{reason:'completed'}]]),
  ...runEvents('run_e',{},[request()],older),
],['run_b'])
const nowMs=Date.parse(now)+1000
const cases=scenes.map(scene=>{
  const byRun=new Map<string,any[]>()
  for(const e of scene.events) byRun.set(e.runId,[...(byRun.get(e.runId)||[]),e])
  for(const events of byRun.values()) replayCodevalancheAgentRun(events)
  return {...scene,
    history:[...byRun.values()].map(events=>buildCodevalancheAgentStudioRunHistoryRow(events,replayCodevalancheAgentRun(events))),
    running:buildCodevalancheAgentRunningWork(scene.events,{nowMs,...(scene.workers?{isWorkerActive:(id:string)=>scene.workers!.includes(id)}:{})}),
  }
})
const texts=[
  'plain text','API_KEY=abc123','api_key = "quoted secret"',"TOKEN='single'",'MY_SECRET=abc;rest','PASSWORD=$HOME',
  'TOKEN=process.env.TOKEN','token = token','apiKey = apiKey','self.password = password','SECRET=getSecret()','SECRET=os.environ[',
  'PASSWORD=true','TOKEN=null','TOKEN=\\"escaped\\" tail','TOKEN=\\"open','TOKEN="unterminated value','TOKEN=[REDACTED]',
  'TOKEN=\u001b[31m[REDACTED]\u001b[0m','TOKEN==x','TOKEN=>x','TOKEN=~x','_TOKEN=abc','X_TOKEN=abc','1_TOKEN=abc','aTOKEN=abc',
  'TOKEN=a + b','TOKEN=cond ? a : b','x sk-abcdef123456 y','xsk-abcdef123456','ghp_abcdefghij','AIzaSyA1234567890abcdefghijklmnopqrstu',
  'AIzaShort1','ya29.abcdefghijkl','GOCSPX-abcdefg','path/1//abcdefghijklmnopqrstuvwxyz','a 1//abcdefghijklmnopqrstuvwxyz',
  'Authorization: Bearer abc.def','authorization : basic Zm9v','{"token":"abc"}','{"apiKey": "abc", "name": "API_KEY=zz"}',
  '{"nested":"{\\"password\\":\\"p\\"}"}','["TOKEN=abc", 1, null]','{"a":1}\nTOKEN=line2','{bad json TOKEN=abc',
  '"api_key": "abc"','{"x":"\\u0074oken=abc"}','TOKEN=\u00e9t\u00e9','TOKEN=abc\u00a0next','PASSWORD = "a\\"b" more',
  'SECRET="x"y','token=abc,def','TOKEN=`cmd`','TOKEN=a\\ b','TOKEN="a"; TOKEN=b','Token=Abc123','password=hunter2 password=again',
  'K\u212aTOKEN=abc','TOKEN=\u{1F600}secret','credential: x','TOKEN=a'+' '.repeat(70)+'+ b','TOKEN=x'+'\t'.repeat(3)+'?',
]
const redactions=texts.map(input=>({input,expected:redactCodevalancheAgentStudioProjectionText(input)}))
const sources=Object.fromEntries(['lib/agent/codevalancheAgentStudioRunHistory.ts','lib/agent/codevalancheAgentRunningWork.ts','lib/agent/codevalancheSecretLikeRedaction.ts','lib/agent/codevalancheAgentStudioProofCard.ts','lib/agent/codevalancheAgentVerificationDerivation.ts','lib/agent/codevalancheChatPresentationState.ts','lib/agent/codevalancheAgentCodexSubagents.ts','lib/agent/codevalancheAgentNativeSubagentSignals.ts'].map(file=>[file,createHash('sha256').update(fs.readFileSync(file)).digest('hex')]))
fs.writeFileSync('tests/fixtures/fn3-agent-runtime/runs-history-extra-node.json',JSON.stringify({now,nowMs,sources,cases,redactions},null,2)+'\n')
console.log(JSON.stringify({cases:cases.length,redactions:redactions.length}))
