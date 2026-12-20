import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { resolveConversationSwitchChatState } from "../../app/studio/_components/containers/useStudioConversationChatStates.ts"
import { createInitialStudioState, studioReducer } from "../../app/studio/_state/studioReducer.ts"
import { resolveCodevalancheStudioModelSelection } from "../../app/studio/_components/codevalancheStudioResolvedModelSelection.ts"

const cloud = {
  id: "codex:fixture", provider: "codex", label: "Fixture", providerStatus: "ready",
  modelChoice: { connectionId: "cloud-b", driverId: "codex", harnessId: "codex", modelId: "fixture" },
  harnessAvailability: [{ harnessId: "codex", executable: true, reason: null }],
}
const base = createInitialStudioState({ previewSession: null, chatModelOptions: [cloud] as never, selectedChatModelId: cloud.id })
const resolve = (chat: typeof base.chat) => resolveCodevalancheStudioModelSelection({
  requestedModelId: chat.selectedChatModelId, options: chat.chatModelOptions, connections: chat.chatModelConnections,
})
function resume(savedChat: typeof base.chat, baseChat = base.chat) {
  return resolveConversationSwitchChatState({ baseChat, savedChat, workspaceId: "project", conversationId: "saved" })
}

test("a saved refusal with unsent work cannot borrow the previous thread's runnable cloud account", () => {
  const local = studioReducer(base, { type: "chat/setSelectedRunModelChoice", modelId: "creator-local:fixture:7b",
    choice: { connectionId: "offline-a", driverId: "creator-local", harnessId: "codex", modelId: "fixture:7b" } as never })
  assert.equal(resolve(base.chat).connectionId, "cloud-b")
  const missing = resume(local.chat)
  assert.equal(missing.selectedChatModelChoice?.connectionId, "offline-a")
  assert.equal(resolve(missing).runnable, false)
  const refused = studioReducer(local, { type: "chat/setSelectedModelId", modelId: "" })
  const restored = resume({ ...refused.chat, agentPrompt: "Local work" })
  assert.equal(restored.agentPrompt, "Local work")
  assert.equal(resolve(restored).connectionId, null)
  assert.equal(restored.selectedChatModelId, "")
  const picked = studioReducer({ ...base, chat: restored }, { type: "chat/setSelectedRunModelChoice",
    modelId: cloud.id, choice: cloud.modelChoice as never })
  assert.equal(resolve(resume(picked.chat)).connectionId, "cloud-b")
})

test("resuming uses the current catalog's read-only status in both directions", () => {
  for (const readOnly of [true, false]) {
    const restored = resume({ ...base.chat, chatModelsReadOnlyPresentation: !readOnly },
      { ...base.chat, chatModelsReadOnlyPresentation: readOnly })
    assert.equal(restored.chatModelsReadOnlyPresentation, readOnly)
  }
})

test("switching profile and thread together retires both active and inactive bindings before returning", async t => {
  const script = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react"
    import { createRoot } from "react-dom/client"
    import { createInitialStudioState, studioReducer } from "@/app/studio/_state/studioReducer"
    import { useStudioConversationChatStates, resolveStudioConversationChatRenderBoundary } from "@/app/studio/_components/containers/useStudioConversationChatStates"
    const root = createRoot(document.getElementById("root"))
    function App({profile, conversationId}) {
      const [studioState, dispatch] = React.useReducer(studioReducer, null, () => createInitialStudioState({previewSession:null}))
      const scope = {workspaceId:"project", conversationId, activeConversationKey:"project:"+conversationId,
        modelAuthorityIdentity:profile, modelAuthorityEpoch:profile+":1"}
      const handle = useStudioConversationChatStates({...scope, studioState, chat:studioState.chat, dispatch,
        onActiveConversationReplaced:()=>{}, setError:()=>{}})
      const {isCurrent,chat} = resolveStudioConversationChatRenderBoundary({...scope, reducerChat:studioState.chat,
        activeModelAuthorityIdentity:profile, activeModelAuthorityEpoch:scope.modelAuthorityEpoch,
        boundConversationKey:handle.activeConversationKeyRef.current, boundModelAuthorityIdentity:handle.activeModelAuthorityIdentityRef.current,
        boundModelAuthorityEpoch:handle.activeModelAuthorityEpochRef.current})
      window.pick = (driverId, connectionId) => {
        dispatch({type:"chat/setPrompt",prompt:connectionId})
        dispatch({type:"chat/setSelectedRunModelChoice",modelId:driverId+":fixture",
          choice:{driverId, connectionId, harnessId:"codex", modelId:"fixture"}})
      }
      window.read = id => {
        const saved = handle.getConversationChatState("project:"+id)
        return [saved.agentPrompt, saved.selectedChatModelChoice?.connectionId ?? null]
      }
      return isCurrent ? <output>{profile+"/"+conversationId+"/"+chat.agentPrompt}</output> : null
    }
    window.visit = (profile, conversationId) => root.render(<App profile={profile} conversationId={conversationId}/>)
    window.visit("A","one")
    window.__ready = true
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const wait = (text: string) => page.getByText(text, { exact: true }).waitFor({ timeout: 5000 })
  const visit = async (profile: string, id: string, prompt = "") => {
    await page.evaluate(([p, key]) => (window as any).visit(p, key), [profile, id])
    await wait(profile + "/" + id + "/" + prompt)
  }
  await wait("A/one/")
  await page.evaluate(() => (window as any).pick("creator-local", "local-a"))
  await wait("A/one/local-a")
  await visit("A", "two")
  await page.evaluate(() => (window as any).pick("codex", "cloud-a"))
  await wait("A/two/cloud-a")
  await visit("A", "one", "local-a")
  const saved = () => page.evaluate(() => ["one", "two"].map(id => (window as any).read(id)))
  assert.deepEqual(await saved(), [["local-a", "local-a"], ["cloud-a", "cloud-a"]])
  await visit("B", "three")
  assert.deepEqual(await saved(), [["", null], ["", null]])
  await visit("B", "two")
  await visit("B", "one")
  assert.deepEqual(await saved(), [["", null], ["", null]])
  assert.deepEqual(errors, [])
})
