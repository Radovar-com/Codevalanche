import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {validateCompanionDeviceSelfRevokeResponse} from '../../desktop/bridge/generated/companionValidators.js'

// Several PCs: Remove on the other PC tells this one with the device's own
// signature (POST /companion/devices/self/revoke).
test('the self-revoke route is on the wire contract and answers exactly {ok, revoked}', ()=>{
  const schema=JSON.parse(readFileSync(new URL('../../desktop/bridge/companionProtocol.schema.json',import.meta.url),'utf8'))
  assert.deepEqual(schema['x-wire-routes']['device-self-revoke'],{request:'CompanionEmptyRequest',response:'CompanionDeviceSelfRevokeResponse'})
  assert.equal(validateCompanionDeviceSelfRevokeResponse({ok:true,revoked:true}),true)
  for(const bad of [{ok:true},{ok:false,revoked:true},{ok:true,revoked:true,deviceId:'dev_1'}])
    assert.equal(validateCompanionDeviceSelfRevokeResponse(bad),false,JSON.stringify(bad))
})
