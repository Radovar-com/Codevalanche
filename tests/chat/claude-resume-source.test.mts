import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("Claude resume cannot use A's retained meter for B or submit A after B has arrived", async t => {
  const script = await buildCodevalancheChromiumBundle({
    sourceRevision: getEnvironment().ASTRA_RESUME_SOURCE_BEFORE === "1" ? "eaed58d59c9345eb32975d364709e3d53c2acfa2" : undefined,
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/containers/agentChatContainerHelpers": "exports.buildStudioConversationHref = () => '/studio'",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {flushSync} from "react-dom"
      import {useCodevalancheDesktopAgentRunActions} from "@/app/studio/_components/containers/useCodevalancheDesktopAgentRunActions"
      import {useClaudeResume} from "@/app/studio/_components/containers/useClaudeResume"

      const workspace = {id:"w",rootDir:"/synthetic"}, key = "w:c"
      const choice = {driverId:"anthropic-cli",harnessId:"claude-code",connectionId:"a".repeat(32),modelId:"fixture"}
      const occupancy = {kind:"retained_context",precision:"exact",source:"provider_reported",
        selectedModelId:"anthropic-cli:fixture",connectionId:choice.connectionId,activeContextTokens:180000,effectiveWindowTokens:200000}
      const answer = id => ({id:"message:desktop-run-assistant:"+id,kind:"agent",relatedId:id,
        createdAt:new Date(Date.now()-40*86400000).toISOString()})
      const text = "Continue the example."
      const chatInputRef = {current:{value:text}}
      let entries = [answer("A")], actions, offer
      window.requests = 0
      window.fetch = async () => {
        window.requests++
        return Response.json({ok:false},{status:409})
      }
      function Chat() {
        actions = useCodevalancheDesktopAgentRunActions({
          workspace,conversationId:"c",conversationKey:key,modelAuthorityIdentity:"synthetic",
          setError(){},setStudioFeedbackToast(){},getActiveConversationKey:()=>key,
          dispatchChatActionForConversation(){},getConversationChatState:()=>({}),
        })
        offer = useClaudeResume({
          input:{selectedWorkspace:workspace,conversationId:"c",conversation:{entries},composerDraftStorageSubject:{tenantId:"test",userId:"test"}},
          session:{modelAuthorityIdentity:"synthetic",chatInputRef,activeConversationKey:key,
            chat:{agentPrompt:text,pendingChatAttachments:[],composerReferences:[],localEntries:[],selectedChatModelId:occupancy.selectedModelId,
              chatModelsStatus:"live",queuedPrompts:[]},isActiveConversationChatStateCurrent:true,isSubmittingRef:{current:new Map()}},
          run:{...actions,agentChatRunActivity:{isRunning:false},readWorkingRun:()=>({isRunning:false}),readPendingHandoffRunId:()=>null},
          draft:{captureComposerDraftSubmissionState:()=>({isContentCurrent:()=>true}),composerDraftRef:{current:null},getActiveComposerDraftWorkspaceRevision:()=>"rev"},
          access:{selectedRunModelChoice:choice,hasCurrentModelAuthority:()=>true,captureCurrentModelAuthorityTicket:()=>({}),
            isModelAuthorityTicketCurrent:()=>true,selectedChatModelIntelligence:null},
        })
        return null
      }
      const root = createRoot(document.getElementById("root"))
      flushSync(()=>root.render(<Chat/>))
      window.checkSource = () => {
        const publish = (runId,contextOccupancy) => actions.setDesktopAgentProjection({runId,status:"finished",contextOccupancy})
        flushSync(()=>publish("A",occupancy))
        const old = offer
        let blocked
        flushSync(()=>{
          // A send event can still hold the previous render while B is already in the store.
          publish("B",null)
          blocked = old?.intercept(text)
        })
        const offeredBeforeTranscript = !!offer
        entries = [...entries,answer("B")]
        flushSync(()=>root.render(<Chat/>))
        const offeredB = !!offer
        flushSync(()=>actions.setDesktopAgentProjection(null))
        const afterClear = !!offer
        const meter = actions.desktopAgentContextOccupancy?.occupancy.activeContextTokens
        flushSync(()=>publish("B",occupancy))
        return {offeredA:!!old,blocked,offeredBeforeTranscript,offeredB,afterClear,meter,
          freshB:!!offer,requests:window.requests,draft:chatInputRef.current.value}
      }
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, "checkSource")()), {
    offeredA: true, blocked: true, offeredBeforeTranscript: false, offeredB: false, afterClear: false,
    meter: 180000, freshB: true, requests: 0, draft: "Continue the example.",
  })
  assert.deepEqual(errors, [])
})
