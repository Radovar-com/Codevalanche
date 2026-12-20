import assert from 'node:assert/strict'
import test from 'node:test'
import { observeCoordinatorTools } from './unelte-coordonator.mjs'

const record = (block, runId='parent') => JSON.stringify({runId,kind:'evidence.added',payload:{content:JSON.stringify({message:{content:[block]}})}})
const call = record({type:'tool_use',id:'one',name:'Write'})
test('a refused Write is distinct from an executed Write and from a missing receipt', () => {
  const result = fields => record({type:'tool_result',tool_use_id:'one',...fields})
  assert.equal(observeCoordinatorTools([call, result({is_error:true,content:'No such tool available: Write'})],'parent').tools[0].status,'refuzat')
  assert.equal(observeCoordinatorTools([call, result({is_error:false,content:'file saved'})],'parent').tools[0].status,'executat')
  assert.equal(observeCoordinatorTools([call],'parent').tools[0].status,'efect-necunoscut')
  assert.equal(observeCoordinatorTools([call,result({is_error:true,content:'unknown partial failure'})],'parent').tools[0].status,'efect-necunoscut')
  assert.deepEqual(observeCoordinatorTools([record({type:'tool_use',id:'two',name:'Edit',input:'parent'},'child')],'parent'),{providerBlocks:0,tools:[]})
})
