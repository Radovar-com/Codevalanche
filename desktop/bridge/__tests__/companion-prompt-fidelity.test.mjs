import test from 'node:test'
import assert from 'node:assert/strict'
import {buildCompanionRunStartBody,buildCompanionProtocolRunStartBody,buildCompanionExternalAgentInputBody} from '../policy.mjs'

const request=prompt=>({workspaceRoot:'D:/synthetic-project',modelId:'actual_model',conversationId:'thread_real',prompt})

test('companion start preserves leading/trailing whitespace, CRLF, combining Unicode and UTF-16 in both PC bodies',()=>{
  const prompt=' \t\r\nExact î\u0301 🧊 payload\r\n\ud800literal\udfff\r\n\t '
  const parsed=buildCompanionRunStartBody(request(prompt))
  assert.equal(parsed.ok,true)
  assert.equal(parsed.body.prompt,prompt)
  assert.equal(buildCompanionProtocolRunStartBody(parsed.body).acceptedPrompt,prompt)
  const tool=buildCompanionExternalAgentInputBody(parsed.body,'run_real').toolInput
  assert.equal(tool.prompt,prompt)
  assert.equal(tool.displayPrompt,prompt)
})

test('blank-only prompts remain refused and preserved whitespace cannot bypass prompt length validation',()=>{
  for(const prompt of ['',' ','\t\r\n']) assert.deepEqual(buildCompanionRunStartBody(request(prompt)),{ok:false,reason:'prompt_required'})
  const tooLong=' '.repeat(80000)+'x'
  assert.deepEqual(buildCompanionRunStartBody(request(tooLong)),{ok:false,reason:'prompt_too_long'})
})
