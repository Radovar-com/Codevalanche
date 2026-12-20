import assert from 'node:assert/strict'
import test from 'node:test'
import { selectQuotaRecoveryModels } from '../../app/studio/_components/codevalancheQuotaRecovery.ts'
const option = (id: string, driverId: string) => ({ id, label: id, modelChoice: { driverId, connectionId: 'a', harnessId: 'codex' }, providerStatus:'ready', harnessAvailability: [{harnessId:'codex',executable:true}] })
test('quota recovery does not offer nonexistent, stored-only or same-provider alternatives',()=>{
  assert.deepEqual(selectQuotaRecoveryModels([], 'codex:one'), {local:null,canSwitchProvider:false})
  assert.equal(selectQuotaRecoveryModels([option('codex:two','codex') as never], 'codex:one').canSwitchProvider,false)
  assert.equal(selectQuotaRecoveryModels([{...option('openai:two','openai'),storedOnly:true} as never], 'codex:one').canSwitchProvider,false)
})

 test('quota recovery offers only executable local and a different ready provider',()=>{
   const cloud=option('openai:two','openai')
   assert.equal(selectQuotaRecoveryModels([cloud as never], 'codex:one').canSwitchProvider,true)
   for(const patch of [{providerStatus:'degraded'},{harnessAvailability:[]},{isStaticPlaceholder:true},{harnessBindingUnavailable:true}]) assert.equal(selectQuotaRecoveryModels([{...cloud,...patch} as never], 'codex:one').canSwitchProvider,false)
   const local={...option('creator-local:qwen','creator-local'),isLocalOfflineCapable:true}
   assert.equal(selectQuotaRecoveryModels([local as never],'codex:one').local?.id,'creator-local:qwen')
   assert.equal(selectQuotaRecoveryModels([{...local,localLaunch:'not_admitted'} as never],'codex:one').local,null)
 })
