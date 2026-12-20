import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import test,{mock} from 'node:test'
import {astra117NativeHostExecutable} from '../_helpers/astra117NativeTestPaths.mts'

let recovered=false
const actions:string[]=[]
const old={id:'revoked-producer',status:'active',createdAtMs:1,updatedAtMs:1,ownerPid:process.pid,changes:[]}
mock.module('../../lib/desktop/codevalancheNativeKernelHostPool.ts',{namedExports:{requestFromKernelHost:async(input:{request:Record<string,any>})=>{
  const {action,turnId,custodyRefs}=input.request
  actions.push(action)
  let payload:unknown
  if(action==='list')payload=[{...old,status:recovered?'interrupted':'active'}]
  else if(action==='recover'){recovered=true;payload={completed:[],interrupted:[old.id],active:[],blocked:[]}}
  else if(action==='prepareCustody')payload=custodyRefs[0]
  else if(action==='begin')payload={id:turnId,status:'active',createdAtMs:2,updatedAtMs:2,ownerPid:process.pid,custodyRefs,changes:[]}
  else throw Error('unexpected action '+action)
  return {result:'agentTurn',action,payload}
}}})
const {requestAgentTurnJournal}=await import('../../lib/desktop/agentTurnJournal.ts')

test('begin reads the post-recovery state when native authority revokes an old live producer',async()=>{
  const workspaceRoot=process.cwd()
  const env={CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(os.tmpdir(),'astra117-readonly-protocol-profile'),CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:astra117NativeHostExecutable()}
  const result=await requestAgentTurnJournal({workspaceRoot,id:'fresh-producer',action:'begin',acquireCustody:true,custodyKind:'guardian',env})
  assert.equal(result.turn?.status,'active')
  assert.deepEqual(actions,['list','recover','list','prepareCustody','begin'])
})
