import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheHarnessAvailability } from "../../lib/ai/codevalancheHarnessExecutability.ts"
const modulePath="../../app/studio/_components/codevalancheStudioSideChatModelRecovery.ts"
const recovery=await import(modulePath).catch(()=>null)
const availability=buildCodevalancheHarnessAvailability({packaged:false,entries:[{harnessId:"claude-code",executable:true,reason:null}] as never},"anthropic-cli")
const choice=(modelId:string,connectionId="account-a")=>({connectionId,driverId:"anthropic-cli",modelId,harnessId:"claude-code"})
const row=(modelId:string,connectionId="account-a",extra:Record<string,unknown>={})=>({id:`anthropic-cli:${modelId}`,label:modelId,provider:"anthropic-cli",providerStatus:"ready",modelChoice:choice(modelId,connectionId),harnessAvailability:availability,...extra})
const opus=choice("claude-opus-5-5"),sonnet=row("claude-sonnet-5-5"),haiku=row("claude-haiku-5-5")
const resolve=(extra:Record<string,unknown>={})=>{
  assert.equal(typeof recovery?.resolveCodevalancheStudioSideChatModelRecovery,"function")
  return recovery!.resolveCodevalancheStudioSideChatModelRecovery({selectedModelId:"anthropic-cli:claude-opus-5-5",selectedModelChoice:opus,
    parent:{modelId:sonnet.id,modelChoice:sonnet.modelChoice},options:[haiku,sonnet],...extra})
}
test("a removed Opus snapshot follows its parent's current valid model before the first same-connection row",()=>{
  assert.equal(resolve()?.id,sonnet.id)
})
test("a missing parent model falls back to the first enabled runnable row of that exact connection",()=>{
  const foreign=row("claude-sonnet-6","account-b"),disabled=row("claude-opus-6","account-a",{providerStatus:"disabled"})
  assert.equal(resolve({parent:{modelId:"anthropic-cli:claude-opus-5-5",modelChoice:opus},options:[foreign,disabled,haiku,sonnet]})?.id,haiku.id)
})
test("a valid explicit side-chat choice remains usable, including another deliberately selected connection",()=>{
  const explicit=row("claude-haiku-5-5","account-b")
  assert.equal(resolve({selectedModelId:explicit.id,selectedModelChoice:explicit.modelChoice,options:[explicit,sonnet]}),null)
  const stored=row("claude-opus-5-5","account-a",{storedOnly:true})
  assert.equal(resolve({selectedModelId:stored.id,selectedModelChoice:stored.modelChoice,options:[stored,sonnet]}),null,"a still-runnable stored-only choice is kept; it is never chosen as a fallback")
})
test("recovery never borrows another connection or guesses one from a retired provider alias",()=>{
  assert.equal(resolve({options:[row("claude-sonnet-6","account-b")]}),null)
  assert.equal(resolve({parent:null,selectedModelChoice:null,options:[sonnet]}),null)
  assert.equal(resolve({parent:null,options:[haiku]})?.id,haiku.id)
  const otherParent=row("claude-sonnet-6","account-b")
  assert.equal(resolve({parent:{modelId:otherParent.id,modelChoice:otherParent.modelChoice},options:[otherParent,haiku]})?.id,haiku.id,"a known side-chat connection is never replaced by another parent's account")
})
test("unknown execution, disabled rows, stored-only rows and a different native harness are not fallbacks",()=>{
  for(const candidate of [row("claude-sonnet-6","account-a",{harnessAvailability:undefined}),row("claude-sonnet-6","account-a",{storedOnly:true}),
    row("claude-sonnet-6","account-a",{providerStatus:"not_signed_in"}),row("claude-sonnet-6","account-a",{modelChoice:{...choice("claude-sonnet-6"),harnessId:"codex"}})]) {
    assert.equal(resolve({options:[candidate]}),null)
  }
})
