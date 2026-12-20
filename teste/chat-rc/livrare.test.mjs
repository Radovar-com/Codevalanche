import assert from 'node:assert/strict'
import { test } from 'node:test'
import { verificaCiorna } from './livrare.mjs'

test('ciorna cere același număr de bule, intenții distincte și acceptări în tura agentului', () => {
  const request = id => ({messageId:id,runId:'run-1'})
  const acknowledgement = (seq,turnId='turn-1') => ({pid:90,seq,turnId})
  const base = {observatie:{bule:1,valoareCamp:'ciorna următoare'},bule:1,ciorna:'ciorna următoare',
    cereri:[request('intent-1')],acceptari:[acknowledgement(2)],tura:{pid:90,turnId:'turn-1'}}
  assert.equal(verificaCiorna(base),true)
  assert.equal(verificaCiorna({...base,intarziereCeruta:true,confirmareRetinuta:false}),false)
  assert.equal(verificaCiorna({...base,intarziereCeruta:true,confirmareRetinuta:true}),true)
  assert.equal(verificaCiorna({...base,acceptari:[]}),false)
  assert.equal(verificaCiorna({...base,acceptari:[acknowledgement(2,'turn-2')]}),false)
  assert.equal(verificaCiorna({...base,acceptari:[acknowledgement(2),acknowledgement(3)]}),false)
  assert.equal(verificaCiorna({...base,observatie:{...base.observatie,bule:2}}),false)
  assert.equal(verificaCiorna({...base,observatie:{...base.observatie,valoareCamp:''}}),false)
  const repeat = {...base,bule:2,observatie:{...base.observatie,bule:2},acceptari:[acknowledgement(2),acknowledgement(3)]}
  assert.equal(verificaCiorna({...repeat,cereri:[request('intent-1'),request('intent-1')]}),false)
  assert.equal(verificaCiorna({...repeat,cereri:[request('intent-1'),request('intent-2')]}),true)
})
