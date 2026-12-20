import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
registerRepositoryImportResolution()
const {buildAgentChatRunChoiceSelection,isAgentChatRestorableRunChoice,isAgentChatSelectedRunChoiceAvailable}=await import("../../app/studio/_components/containers/agentChatNativeDefaultSelection.ts")

const binding=(modelId:string,driverId="anthropic-cli",harnessId="claude-code",connectionId="worker-account")=>({connectionId,driverId,modelId,harnessId})
const row=(id:string,choice:ReturnType<typeof binding>)=>({id,label:id,provider:choice.driverId,providerStatus:"ready",modelChoice:choice,harnessAvailability:[{harnessId:choice.harnessId,executable:true,reason:null}]})

for(const [model,driver,harness,prefix] of [["claude-sonnet-5-5","anthropic-cli","claude-code","claude"],["claude-haiku-5-5","anthropic-cli","claude-code","claude"],["gpt-6.1-terra","codex","codex","codex"],["lfm2.5:24b-a2b","creator-local","codex","creator-local"]]){
  test("captured "+model+" uses the catalog's spelling and retains its full execution choice",()=>{
    const choice=binding(model,driver,harness),options=[row(prefix+":"+model,choice)]
    assert.equal(isAgentChatRestorableRunChoice({choice,options:options as never,connections:[]}),true)
    const selected=buildAgentChatRunChoiceSelection(choice as never,undefined,options as never)
    assert.equal(selected.modelId,options[0].id)
    assert.deepEqual(selected.modelChoice,choice)
  })
}

for(const patch of [{connectionId:"another-account"},{harnessId:"codex"},{driverId:"anthropic"},{modelId:"claude-haiku-5-5"}]){
  test("a model alias does not borrow a different binding "+JSON.stringify(patch),()=>{
    const choice=binding("claude-sonnet-5-5"),options=[row("claude:claude-sonnet-5-5",{...choice,...patch})]
    assert.equal(isAgentChatRestorableRunChoice({choice,options:options as never,connections:[]}),false)
    assert.deepEqual(buildAgentChatRunChoiceSelection(choice as never,undefined,options as never),{modelId:"anthropic-cli:claude-sonnet-5-5",modelChoice:choice})
  })
}

test("malformed saved choices and an absent model remain unavailable",()=>{
  assert.equal(isAgentChatRestorableRunChoice({choice:{driverId:"anthropic-cli"},options:[]}),false)
  assert.equal(isAgentChatRestorableRunChoice({choice:binding("claude-sonnet-5-5"),inventory:{entries:[]} as never,options:[]}),false)
})

test("cold or empty catalog preserves saved intent without authorizing execution",()=>{
  const choice=binding('claude-sonnet-5-5')
  assert.equal(isAgentChatRestorableRunChoice({choice,options:[],inventory:null}),true,'unknown catalog does not erase saved display intent')
  for(const resolved of [{runnable:false,option:null},{runnable:true,option:row('claude:claude-sonnet-5-5',choice)}]){
    assert.equal(isAgentChatSelectedRunChoiceAvailable({choice:choice as never,options:[],connections:[],inventory:null,resolved:resolved as never}),false,'display intent is not an available current binding')
  }
})
