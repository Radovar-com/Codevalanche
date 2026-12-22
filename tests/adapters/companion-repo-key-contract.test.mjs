import test from 'node:test'
import assert from 'node:assert/strict'
import {validateCompanionWorkspace, validateCompanionWorkspaceWire} from '../../desktop/bridge/generated/companionValidators.js'

// Several PCs: `repoKey` is optional, additive, and
// only ever a 64-hex SHA-256, so a path or a remote URL can never ride in it.
test('a catalog workspace may carry a repoKey that is a sha-256 and nothing else', ()=>{
  const workspace={id:'ws_1',name:'project',rootDir:'C:\\work\\project'}
  for(const validate of [validateCompanionWorkspace,validateCompanionWorkspaceWire]){
    assert.equal(validate(workspace),true,'older hosts send no key')
    assert.equal(validate({...workspace,repoKey:'ab'.repeat(32)}),true)
    for(const bad of ['AB'.repeat(32),'ab'.repeat(31),'https://example.com/team/project','C:\\work\\project',42])
      assert.equal(validate({...workspace,repoKey:bad}),false,String(bad))
  }
})
