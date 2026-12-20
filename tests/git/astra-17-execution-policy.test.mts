import '../_helpers/codevalancheTestSandboxIsolate.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCodevalancheAgentProviderPolicyContext as context, canReachSafeCancelledState, defaultCancelPolicyForCapability, findCodevalancheAgentApprovalRequestedPayload } from '../../lib/agent/codevalancheAgentRunPolicyContext.ts'

test('cancel waits for every running provider regardless of cancellation policy', () => {
  for (const cancelPolicy of ['reversible','boundary_only','non_cancelable_after_start']) {
    assert.equal(canReachSafeCancelledState({toolCalls:[{cancelPolicy,status:'running'}]} as any),false)
    assert.equal(canReachSafeCancelledState({toolCalls:[{cancelPolicy,status:'resolved'}]} as any),true)
  }
  assert.equal(defaultCancelPolicyForCapability('terminal.exec'),'non_cancelable_after_start')
  assert.equal(defaultCancelPolicyForCapability('fs.write_file'),'reversible')
  assert.equal(defaultCancelPolicyForCapability('unknown'),'boundary_only')
})
test('policy context attaches only to sensitive capabilities and copies permission snapshot', () => {
  const state:any={runId:'run',actor:{id:'actor'},workspace:{rootRef:'local:/tmp/project'},permissionSnapshot:[{scope:'fs.write',grant:'ask',boundary:'run'}],toolCalls:[]}
  const action:any={type:'call_provider',capabilityId:'fs.write_file',providerId:'fs',toolCallId:'call',input:{relativePath:'x.txt'}}
  assert.deepEqual(context({state,action:{...action,capabilityId:'fs.list_dir'},events:[]}),{})
  const result=context({state,action,events:[]}).policyContext!
  assert.equal(result.runId,'run'); assert.equal(result.permissionMode,'ask'); assert.deepEqual(result.oneTimeGrants,[])
  result.permissionSnapshot![0]!.grant='auto'
  assert.equal(state.permissionSnapshot[0].grant,'ask')
  assert.deepEqual(context({state:{...state,actor:null},action,events:[]}),{})
})
test('approval lookup ignores grants and unrelated requests',()=>{
 const payload:any={approvalId:'wanted',scope:'fs.write'}
 assert.equal(findCodevalancheAgentApprovalRequestedPayload([{kind:'approval.granted',payload},{kind:'approval.requested',payload:{approvalId:'other'}},{kind:'approval.requested',payload}] as any,'wanted'),payload)
 assert.equal(findCodevalancheAgentApprovalRequestedPayload([],'absent'),null)
})
