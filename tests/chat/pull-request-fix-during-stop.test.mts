import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

async function mount(t: import("node:test").TestContext) {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "app/studio/_components/containers/studioDurableUiStateClient": "exports.flushStudioPullRequestProposal=()=>Promise.resolve(true)",
    },
    entry: `
      import React from "react"
      import {flushSync} from "react-dom"
      import {createRoot} from "react-dom/client"
      import {useAgentChatPullRequestFixEvents} from "@/app/studio/_components/containers/useAgentChatPullRequestFixEvents"
      import {deliverPullRequestFixToConversation} from "@/app/studio/_components/codevalancheStudioPullRequestFixDelivery"
      import {noteAgentChatPersonStop} from "@/app/studio/_components/containers/agentChatReturnedFollowUp"
      import {buildStudioChatConversationKey} from "@/app/studio/_components/containers/studioConversationChatState"
      const workspaceId="workspace-a", conversationId="chat-a"
      const key=id=>buildStudioChatConversationKey(workspaceId,id)
      const submitted=[], edits=[], failures=[]
      function App(){
        const [isCurrent, setCurrent]=React.useState(true)
        const chatInputRef=React.useRef(null)
        const wait=React.useRef(null)
        useAgentChatPullRequestFixEvents({
          input:{conversationId,selectedWorkspace:{id:workspaceId}},
          activeConversationKey:key(conversationId), chatInputRef,
          chat:{agentPrompt:"draft"}, dispatch:a=>edits.push(a),patchActiveComposerDraft:a=>edits.push(a),
          modelAuthorityEpoch:"ready",isCurrent,isDraftCurrent:true,reportFailure:()=>failures.push("failed"),
          waitForPermission:()=>wait.current,submitFix:async p=>{submitted.push(p)}
        })
        React.useEffect(()=>{
          window.__step=async (prompt,stop,phase="permission")=>{
            const navigate=phase!=="permission"
            if(navigate) flushSync(()=>setCurrent(false))
            let release
            const permission=new Promise(resolve=>{release=resolve})
            wait.current=permission
            const result=deliverPullRequestFixToConversation({workspaceId,conversationId,prompt,pullRequestNumber:7})
            if(stop && phase==="before-mount") noteAgentChatPersonStop(key(stop))
            if(navigate) {
              flushSync(()=>setCurrent(true))
              // The destination has scheduled its frame but has not sent the fix.
              await Promise.resolve()
            }
            if(stop && phase!=="before-mount") noteAgentChatPersonStop(key(stop))
            release("admitted")
            await permission
            await new Promise(resolve=>requestAnimationFrame(()=>resolve()))
            if(failures.length)throw Error("Stop must not report a permission failure")
            return {mode:result.mode,submitted:[...submitted],edits:[...edits],draft:chatInputRef.current.value}
          }
          window.__ready=true
        },[])
        return <form data-pull-request-fix-ready="true"><textarea ref={chatInputRef} defaultValue="draft" /></form>
      }
      createRoot(document.getElementById("root")).render(<App/>)
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle)
  return { page, errors }
}

test("Fix waiting for permission respects a later Stop in its own conversation only", async t => {
  const { page, errors } = await mount(t)
  const step = (prompt: string, stop: string | null) => page.evaluate(
    ([p, s]) => (window as any).__step(p,s), [prompt,stop])
  const other = await step("before unrelated stop", "chat-b")
  const same = await step("before targeted stop", "chat-a")
  const fresh = await step("fresh", null)
  const expected = {mode:"immediate",submitted:["before unrelated stop"],edits:[],draft:"draft"}
  assert.deepEqual(errors, [])
  assert.deepEqual(other, expected)
  assert.deepEqual(same, expected)
  assert.deepEqual(fresh, {...expected,submitted:[...expected.submitted,"fresh"]})
})

for (const phase of ["before-mount", "before-frame"]) {
  test("a pending Fix respects a targeted Stop " + phase, async t => {
    const { page, errors } = await mount(t)
    const step = (prompt: string, stop: string | null) => page.evaluate(
      ([p, s, at]) => (window as any).__step(p, s, at), [prompt, stop, phase])
    const other = await step("before unrelated stop", "chat-b")
    const same = await step("before targeted stop", "chat-a")
    const fresh = await step("fresh", null)
    const expected = {mode:"queued_for_navigation",submitted:["before unrelated stop"],edits:[],draft:"draft"}
    assert.deepEqual(errors, [])
    assert.deepEqual(other, expected)
    assert.deepEqual(same, expected)
    assert.deepEqual(fresh, {...expected,submitted:[...expected.submitted,"fresh"]})
  })
}
