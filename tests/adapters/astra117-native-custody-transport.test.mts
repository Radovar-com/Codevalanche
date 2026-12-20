import '../_helpers/codevalancheTestSandboxIsolate.mts'
import assert from 'node:assert/strict'
import test,{mock} from 'node:test'
const calls:Record<string,any>[]=[]
const binding={generation:'11111111-1111-4111-8111-111111111111',operationId:'22222222-2222-4222-8222-222222222222',runId:'run-A',requestSha256:'a'.repeat(64)}
const ref={turnId:'b'.repeat(64),binding,ticket:'33333333-3333-4333-8333-333333333333',kind:'native' as const}
let live=false
let wrongLaunchScope=false
mock.module('../../lib/desktop/codevalancheDesktopBackendLifecycleClient.ts',{namedExports:{getCodevalancheDesktopBackendLifecycleClient:()=>({status:()=>({ready:true,generation:binding.generation}),captureRequest:(message:Record<string,any>)=>{calls.push(message);return {ok:true,send:async()=>{
 switch(message.action){case'operation':return {ok:true,phase:'executing'};case'validateExecution':return{ok:true};case'prepareTurnCustody':return{ok:true,custody:ref};case'attachTurnCustody':return{ok:true,custody:ref};case'spawnProcess':return{ok:true,processIdentity:'44444444-4444-4444-8444-444444444444',pid:42,agentTurnCustody:wrongLaunchScope?{...ref,binding:{...binding,operationId:'different-operation'}}:ref};case'proveTurnCustody':return live?{ok:false,error:'turn_custody_writer_alive'}:{ok:true,ownerDead:false,ownerPid:process.pid,proof:{format:'codevalanche.agent-turn-closure/v1',workspaceRoot:'/project',turnId:ref.turnId,binding,ticket:ref.ticket,proofToken:ref.ticket,kind:'native',attempts:[]}};default:throw Error('unexpected action')}
 }}}})}})
const transport=await import('../../lib/desktop/codevalancheDesktopNativeRunTransport.ts')
test('native custody prepare is authenticated and precedes untouched official launch',async()=>{
 calls.length=0
 const owner=transport.retainCodevalancheNativeRunTransport({...binding,journalLogId:'log-A',tenantId:'tenant-A',userId:'user-A',workspaceId:'workspace-A',conversationId:'conversation-A',origin:'studio',admissionRequestId:'admission-A'} as never,'private-permit')
 await owner.withProvider(async()=>{
  const prepared=await transport.prepareActiveCodevalancheTurnCustody({workspaceRoot:'/project',turnId:'run-A'})
  assert.deepEqual(prepared,ref)
  const child=await transport.createCodevalancheNativeProviderProcess({executablePath:'/official/claude',args:['--print','hello'],cwd:'/project',env:{HUMAN_LOGIN:'unchanged'}})
  assert.deepEqual(child.agentTurnCustody,ref)
  assert.deepEqual(child.nativeBinding,{...binding,processIdentity:'44444444-4444-4444-8444-444444444444'})
 })
 const prepare=calls.find(x=>x.action==='prepareTurnCustody')!
 assert.equal(prepare.request.permitNonce,'private-permit')
 assert.equal(prepare.request.ownerPid,process.pid)
 assert.equal('tenantId' in prepare.request,false,'custody DTO carries the exact native scope, no unrelated authority fields')
 const spawn=calls.find(x=>x.action==='spawnProcess')!
 assert.ok(calls.indexOf(prepare)<calls.indexOf(spawn))
 assert.deepEqual(spawn.request.agentTurnCustody,ref)
 assert.deepEqual({executable:spawn.request.executable,args:spawn.request.args,cwd:spawn.request.cwd,env:spawn.request.env},{executable:'/official/claude',args:['--print','hello'],cwd:'/project',env:{HUMAN_LOGIN:'unchanged'}})
})
test('closure proof can be queried after leaving producer context; live writers are never certified',async()=>{
 live=true
 await assert.rejects(transport.proveCodevalancheTurnCustody({workspaceRoot:'/project',turnId:ref.turnId,binding}),/turn_custody_writer_alive/)
 live=false
 const proof=await transport.proveCodevalancheTurnCustody({workspaceRoot:'/project',turnId:ref.turnId,binding})
 assert.equal(proof?.proofToken,ref.ticket)
 assert.equal(proof?.ownerDead,false)
})

test('a child receipt cannot borrow custody from another native operation',async()=>{
 const owner=transport.retainCodevalancheNativeRunTransport({...binding,journalLogId:'log-A',tenantId:'tenant-A',userId:'user-A',workspaceId:'workspace-A',conversationId:'conversation-A',origin:'studio',admissionRequestId:'admission-A'} as never,'private-permit')
 await owner.withProvider(async()=>{
  await transport.prepareActiveCodevalancheTurnCustody({workspaceRoot:'/project',turnId:'run-A'})
  wrongLaunchScope=true
  try{await assert.rejects(transport.createCodevalancheNativeProviderProcess({executablePath:'/official/codex',args:['login','status'],cwd:'/project',env:{}}),/turn_custody_binding_mismatch/)}finally{wrongLaunchScope=false}
 })
})
