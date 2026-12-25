/**
 * Review (Working-mark lane, 11 Oct 2026): two of the composer's choices were
 * one value for the whole chat container instead of one per conversation.
 *
 *   - The effort (`selectedChatModelReasoning`): after a conversation switch the
 *     composer showed the PREVIOUS conversation's effort until the draft
 *     hydration effect ran, so the first render of the new conversation wore
 *     the old one's level.
 *   - The harness choice (`chatModelHarnessSelections`), keyed by driver only:
 *     picking a harness in one conversation changed what every other
 *     conversation sends for that driver.
 *
 * Both now live per conversation (useAgentChatConversationSelections.ts), read
 * in render from the active conversation key, so the FIRST render after a
 * switch already carries that conversation's own choices. Mounted in headless
 * Chromium with the real hook and React; every render is recorded.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_TEST_REPO_ROOT,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const ENTRY = `
  import { createElement } from "react"
  import { flushSync } from "react-dom"
  import { createRoot } from "react-dom/client"
  import { useAgentChatConversationSelections } from "@/app/studio/_components/containers/useAgentChatConversationSelections"
  import { rememberCodevalancheStudioModelAccountSelections } from "@/app/studio/_components/codevalancheStudioModelPickerAccountMemory"

  const renders = []
  let selections = null
  let shownKey = null
  function Probe({ conversationKey }) {
    selections = useAgentChatConversationSelections(conversationKey)
    shownKey = conversationKey
    renders.push({
      key: conversationKey,
      reasoning: selections.selectedChatModelReasoning,
      harnesses: { ...selections.chatModelHarnessSelections },
      accounts: { ...selections.chatModelAccountSelections },
    })
    return null
  }
  const root = createRoot(document.getElementById("root"))
  globalThis.__selections = {
    show(conversationKey) {
      renders.length = 0
      flushSync(() => root.render(createElement(Probe, { conversationKey })))
      return renders.slice()
    },
    choose(reasoning, harnesses) {
      renders.length = 0
      flushSync(() => {
        selections.setSelectedChatModelReasoning(reasoning)
        // The picker's own write: the harness map of the conversation on screen.
        selections.setChatModelHarnessMemory((previous) =>
          rememberCodevalancheStudioModelAccountSelections(previous, shownKey, harnesses))
      })
      return renders.slice()
    },
  }
  globalThis.__selections.show("ws|conversation-a")
  globalThis.__ready = true
`

type Rendered = { key: string; reasoning: string | null; harnesses: Record<string, string>; accounts: Record<string, string> }
type SelectionsProbe = { show(key: string): Rendered[]; choose(reasoning: string | null, harnesses: Record<string, string>): Rendered[] }

test("effort and harness choices belong to their conversation from the first render after a switch", async (t) => {
  const bundle = await buildCodevalancheChromiumBundle({ entry: ENTRY })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle)
  const show = (key: string) => page.evaluate((conversationKey) =>
    (globalThis as unknown as { __selections: SelectionsProbe }).__selections.show(conversationKey), key)
  const choose = (reasoning: string | null, harnesses: Record<string, string>) => page.evaluate(([level, map]) =>
    (globalThis as unknown as { __selections: SelectionsProbe }).__selections.choose(level, map), [reasoning, harnesses] as const)

  const chosen = await choose("high", { codex: "claude-code" })
  assert.deepEqual(chosen.at(-1), { key: "ws|conversation-a", reasoning: "high", harnesses: { codex: "claude-code" }, accounts: {} })

  const toB = await show("ws|conversation-b")
  assert.ok(toB.length > 0)
  assert.deepEqual(toB[0], { key: "ws|conversation-b", reasoning: null, harnesses: {}, accounts: {} },
    "the first render of B carries none of A's choices")
  assert.deepEqual(await choose("low", {}), [{ key: "ws|conversation-b", reasoning: "low", harnesses: {}, accounts: {} }])

  const backToA = await show("ws|conversation-a")
  assert.deepEqual(backToA[0], { key: "ws|conversation-a", reasoning: "high", harnesses: { codex: "claude-code" }, accounts: {} },
    "A's own choices are back on the first render, and B's never reached it")
  assert.deepEqual((await show("ws|conversation-b"))[0]?.reasoning, "low")
  assert.deepEqual(errors, [])
})

test("the chat container reads the effort and the harness choice per conversation, not from container-wide state", () => {
  const container = [
    readFileSync(path.join(CODEVALANCHE_TEST_REPO_ROOT, "app/studio/_components/containers/useAgentChatSessionState.ts"), "utf8"),
    readFileSync(path.join(CODEVALANCHE_TEST_REPO_ROOT, "app/studio/_components/containers/AgentChatContainer.tsx"), "utf8"),
  ].join("\n")
  assert.match(container, /useAgentChatConversationSelections\(activeConversationKey\)/)
  assert.doesNotMatch(container, /useState<ChatModelIntelligenceLevel \| null>/, "no container-wide effort")
  assert.doesNotMatch(container, /\[chatModelHarnessSelections, setChatModelHarnessSelections\] = useState/, "no container-wide harness map")
  // The voice model is reported only once the chat state on screen is the conversation's own.
  // Connections: a read-only catalog presentation may hold the report back, but the guard stays first.
  const voiceModelReport = readFileSync(path.join(CODEVALANCHE_TEST_REPO_ROOT, "app/studio/_components/containers/useAgentChatVoiceModelReport.ts"), "utf8")
  assert.match(voiceModelReport, /useEffect\(\(\) => \{\s*\n\s*\/\/[^\n]*\n\s*if \(!isActiveConversationChatStateCurrent\) return\s*\n(?:(?!\}, \[)[\s\S])*?input\.onSelectedVoiceModelChange\?\.\(/)
})
