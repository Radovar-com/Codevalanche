import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  codevalancheVoiceHandsFreeConversationKey,
  isCodevalancheVoiceHandsFreeConversation,
  markCodevalancheVoiceHandsFreeConversation,
} from "../lib/codevalanche/voice/codevalancheVoiceHandsFreeConversations.ts"
import { isCodevalancheVoiceHandsFreeSupported } from "../lib/codevalanche/voice/codevalancheVoiceHandsFreeCapability.ts"
import { CODEVALANCHE_VOICE_TURN_INSTRUCTION, buildCodevalancheVoiceTurnPrompt } from "../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"
import { projectCodevalancheVisiblePrompt } from "../lib/codevalanche/workspace/codevalancheVisiblePrompt.ts"
import { projectAssistantMessageBodyForDisplay, readChatMessageCopyText } from "../app/studio/_components/chatMessageMarkdown.ts"
import { startCodevalancheAgentStudioExternalRun } from "../lib/agent/codevalancheAgentStudioClient.ts"
import {
  CODEVALANCHE_VOICE_SPOKEN_PHRASE_KEYS,
  preloadCodevalancheVoiceSpokenPhrases,
  resolveCodevalancheVoiceSpokenPhrases,
} from "../app/studio/_components/codevalancheVoiceSpokenPhrases.ts"
import { CODEVALANCHE_STUDIO_LOCALE_KEYS } from "../lib/localization/codevalancheStudioLocaleKeys.ts"
import { loadCodevalancheLocaleBundle } from "../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../lib/localization/codevalancheLocaleCatalog.ts"

test("a conversation is hands-free exactly while it is marked, and the mark counts its holders", () => {
  const key = codevalancheVoiceHandsFreeConversationKey("ws", "c1")
  const asked = { workspaceId: "ws", conversationIds: ["c1"] }
  assert.equal(isCodevalancheVoiceHandsFreeConversation(asked), false)
  const releaseA = markCodevalancheVoiceHandsFreeConversation(key)
  const releaseB = markCodevalancheVoiceHandsFreeConversation(key)
  assert.equal(isCodevalancheVoiceHandsFreeConversation(asked), true)
  releaseA()
  releaseA()
  assert.equal(isCodevalancheVoiceHandsFreeConversation(asked), true, "a second release of the same mark changes nothing")
  releaseB()
  assert.equal(isCodevalancheVoiceHandsFreeConversation(asked), false)
})

test("a new task's first turn counts: the conversation it was written in, or the one it runs in", () => {
  const release = markCodevalancheVoiceHandsFreeConversation(codevalancheVoiceHandsFreeConversationKey("ws", "draft-1"))
  try {
    assert.equal(isCodevalancheVoiceHandsFreeConversation({ workspaceId: "ws", conversationIds: ["real-9", "draft-1"] }), true)
    assert.equal(isCodevalancheVoiceHandsFreeConversation({ workspaceId: "other", conversationIds: ["draft-1"] }), false)
    assert.equal(isCodevalancheVoiceHandsFreeConversation({ workspaceId: "ws", conversationIds: ["real-9", null, ""] }), false)
    assert.equal(isCodevalancheVoiceHandsFreeConversation({ workspaceId: null, conversationIds: ["draft-1"] }), false)
  } finally {
    release()
  }
})

test("hands-free is offered for every route that takes a turn and writes text back", () => {
  for (const id of ["claude:opus", "codex:gpt", "gemini:pro", "kimi:k2", "deepseek:v4", "grok:4", "local:gemma"]) {
    assert.equal(isCodevalancheVoiceHandsFreeSupported({ id }), true, id)
    assert.equal(isCodevalancheVoiceHandsFreeSupported({ id, providerStatus: "ready", capabilities: { textChat: true, externalAgent: false } }), true, id)
    assert.equal(isCodevalancheVoiceHandsFreeSupported({ id, providerStatus: "degraded" }), true, id)
  }
})

test("hands-free is not offered where the route cannot hold a turn", () => {
  assert.equal(isCodevalancheVoiceHandsFreeSupported(null), false)
  assert.equal(isCodevalancheVoiceHandsFreeSupported({ id: " " }), false)
  assert.equal(isCodevalancheVoiceHandsFreeSupported({ id: "x", isStaticPlaceholder: true }), false)
  for (const providerStatus of ["missing_secret", "not_signed_in", "disabled", "mode_excluded"] as const) {
    assert.equal(isCodevalancheVoiceHandsFreeSupported({ id: "x", providerStatus }), false, providerStatus)
  }
  assert.equal(isCodevalancheVoiceHandsFreeSupported({ id: "local:big", localLaunch: "not_admitted" }), false)
  assert.equal(isCodevalancheVoiceHandsFreeSupported({ id: "x", capabilities: { textChat: false, externalAgent: false } }), false)
})

test("the first thing said in a new conversation is a voice turn: the mark is found under the place it was said in", () => {
  // Owner, 10 Nov 2026: his first sentence in a new conversation reached the agent as a typed message, with no voice
  // instruction. By the time that run starts, the draft already carries the id of the conversation it became, so both
  // ids name the new conversation while the mark is still held under the draft's key.
  const release = markCodevalancheVoiceHandsFreeConversation("project-1:draft-new")
  try {
    const afterMaterialization = { workspaceId: "project-1", conversationIds: ["conversation-9", "conversation-9"] }
    assert.equal(isCodevalancheVoiceHandsFreeConversation(afterMaterialization), false, "the two ids alone miss it (the defect)")
    assert.equal(isCodevalancheVoiceHandsFreeConversation({ ...afterMaterialization, conversationKeys: ["project-1:draft-new"] }), true)
    // Another project's draft, or no key, says nothing.
    assert.equal(isCodevalancheVoiceHandsFreeConversation({ workspaceId: "project-2", conversationIds: ["conversation-9"], conversationKeys: ["project-1:draft-new"] }), false)
    assert.equal(isCodevalancheVoiceHandsFreeConversation({ ...afterMaterialization, conversationKeys: [null, undefined] }), false)
  } finally { release() }
  // The run's start hands it the place the message was written in (a source check: the lifecycle cannot be mounted here).
  const lifecycle = readFileSync(new URL("../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts", import.meta.url), "utf8")
  assert.match(lifecycle, /conversationKeys: \[\(runContext as \{ presentationConversationKey\?: string \| null \}\)\.presentationConversationKey\]/)
})

test("the person never sees the hidden instruction: transcript projection, user row and copy", () => {
  const sent = buildCodevalancheVoiceTurnPrompt("Ce face scriptul dev?")
  assert.ok(sent.includes(CODEVALANCHE_VOICE_TURN_INSTRUCTION))
  assert.equal(projectCodevalancheVisiblePrompt({ displayPrompt: sent }), "Ce face scriptul dev?")
  assert.equal(projectCodevalancheVisiblePrompt({ prompt: sent }), "Ce face scriptul dev?")
  assert.equal(projectCodevalancheVisiblePrompt({ displayPrompt: "Plain words." }), "Plain words.")
  assert.equal(projectCodevalancheVisiblePrompt({ displayPrompt: null, prompt: null }), null)
  assert.equal(readChatMessageCopyText(sent), "Ce face scriptul dev?")
})

test("an answer shows its spoken sentence as a paragraph, never the markers, also while streaming", () => {
  const answer = "<voice>Am găsit scriptul.</voice>\n\nScriptul `dev` pornește serverul."
  assert.equal(projectAssistantMessageBodyForDisplay(answer), "Am găsit scriptul.\n\nScriptul `dev` pornește serverul.")
  assert.equal(projectAssistantMessageBodyForDisplay("<vo", { streaming: true }), "")
  assert.equal(projectAssistantMessageBodyForDisplay("<voice>Am găs", { streaming: true }), "Am găs")
  assert.equal(readChatMessageCopyText(answer), "Am găsit scriptul.\n\nScriptul `dev` pornește serverul.")
  const twoMessages = "<voice>Verific fișierul.</voice>\n\nCitesc.\n\n<voice>Am verificat.</voice>\n\nDetalii."
  assert.equal(projectAssistantMessageBodyForDisplay(twoMessages), "Verific fișierul.\n\nCitesc.\n\nAm verificat.\n\nDetalii.")
  const inCode = "```\n<voice>not a block</voice>\n```"
  assert.equal(projectAssistantMessageBodyForDisplay(inCode), inCode)
})

async function refusedTurn(prompt: string, voiceTurn?: boolean) {
  const calls: string[] = []
  const started: string[] = []
  let body: {
    acceptedPrompt: string
    send: { voiceTurn: boolean; toolInput: { prompt: string; displayPrompt: string } }
  } | undefined
  // The run and harness input now travel together. Refuse the single request
  // and verify that no second send or run adoption follows the refusal.
  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/ws", prompt, displayPrompt: prompt, voiceTurn,
    conversationId: "c1", selectedModelId: "codex:gpt",
    onRunStarted: id => { started.push(id) },
    fetchImpl: async (url, init) => {
      calls.push(init?.method + " " + url)
      body = JSON.parse(String(init?.body))
      return Response.json({ requestId: "fixture-refusal", ok: false, error: "start_request_conflict" }, { status: 409 })
    },
  })
  assert.equal(result.error, "start_request_conflict")
  assert.deepEqual(started, [])
  assert.deepEqual(calls, ["POST /api/codevalanche-desktop/agent/runs"])
  assert.ok(body)
  assert.equal(body.acceptedPrompt, prompt)
  assert.equal(body.send.voiceTurn, voiceTurn === true)
  return body.send.toolInput
}

test("a hands-free run gives the harness the instruction while the run records the words that were said", async () => {
  const toolInput = await refusedTurn("Câte teste sunt?", true)
  assert.equal(toolInput.prompt, buildCodevalancheVoiceTurnPrompt("Câte teste sunt?"))
  assert.equal(toolInput.displayPrompt, "Câte teste sunt?")
})

test("an ordinary run is untouched", async () => {
  const toolInput = await refusedTurn("Typed.")
  assert.equal(toolInput.prompt, "Typed.")
  assert.equal(toolInput.displayPrompt, "Typed.")
})

test("the spoken phrases exist in every language and are said in the language that was spoken", async () => {
  for (const key of Object.values(CODEVALANCHE_VOICE_SPOKEN_PHRASE_KEYS)) {
    assert.ok((CODEVALANCHE_STUDIO_LOCALE_KEYS as readonly string[]).includes(key), key)
  }
  for (const tag of CODEVALANCHE_UI_LOCALE_TAGS) {
    const bundle = await loadCodevalancheLocaleBundle(tag)
    for (const key of Object.values(CODEVALANCHE_VOICE_SPOKEN_PHRASE_KEYS)) {
      const message = bundle?.messages[key]
      assert.ok(typeof message === "string" && message.trim().length > 0, `${tag} ${key}`)
    }
  }
  assert.deepEqual(resolveCodevalancheVoiceSpokenPhrases("en"), {
    detailsOnScreen: "The details are on screen.",
    doneDetailsOnScreen: "Done. The details are on screen.",
  })
  preloadCodevalancheVoiceSpokenPhrases("ro")
  await loadCodevalancheLocaleBundle("ro")
  assert.equal(resolveCodevalancheVoiceSpokenPhrases("ro").doneDetailsOnScreen, "Gata. Detaliile sunt pe ecran.")
  assert.equal(resolveCodevalancheVoiceSpokenPhrases("ro-RO").detailsOnScreen, "Detaliile sunt pe ecran.")
  // A language the app does not offer is answered in English, not in silence.
  assert.equal(resolveCodevalancheVoiceSpokenPhrases("xx").detailsOnScreen, "The details are on screen.")
  assert.equal(resolveCodevalancheVoiceSpokenPhrases(null).detailsOnScreen, "The details are on screen.")
})
