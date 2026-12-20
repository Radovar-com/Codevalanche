import "./_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { createAgentChatSubmitFixture } from "./_helpers/agentChatSubmitFixture.mts"
import { clearAgentChatSubmittedComposerDraft } from "../app/studio/_components/containers/agentChatSubmittedDraftRestore.ts"
import { readAgentChatDraftDisplayBody } from "../app/studio/_components/containers/agentChatRunLifecycleEntries.ts"

// The admission IO is stood in for; submit-entry, draft building and the
// accepted-draft clear decision are production functions.
for (const withFigma of [false, true]) {
  test(`accepted direct send clears its unchanged composer, Figma=${withFigma}`, async () => {
    const words = "Implement this screen"
    const textarea = { value: words }
    let acceptedBody: string | undefined
    let cleared: boolean | undefined
    const fixture = createAgentChatSubmitFixture({ entry: {
      chatInputRef: { current: textarea as HTMLTextAreaElement },
      readFigmaContext: () => withFigma ? {
        url: "https://www.figma.com/design/SyntheticFileKey/Screen?node-id=1-2",
        fileName: "Synthetic Screen",
      } : null,
      submitDraftAfterPermission: async ({ draft }) => {
        acceptedBody = draft.body
        // Same arguments as createAgentChatSubmittedDraftLifecycleHandlers:
        // the submitted display body and the literal current textarea value.
        cleared = clearAgentChatSubmittedComposerDraft({
          submittedBody: readAgentChatDraftDisplayBody(draft),
          currentBody: textarea.value,
          isContentCurrent: true,
          runContext: { conversationId: "conv", conversationKey: "ws:conv" },
          activeConversationKey: "ws:conv",
          renderedConversationId: "conv",
          clearActiveInput: () => { textarea.value = "" },
          patchActiveComposerDraft() {},
          patchStoredComposerDraft() {},
        })
        return true
      },
    } })
    const outcome = await fixture.entryActions.handleRunAgentLoop(
      { preventDefault() {} } as never,
      null,
    )
    assert.equal(outcome, "accepted")
    assert.ok(acceptedBody?.startsWith(words))
    if (withFigma) assert.ok(acceptedBody.includes("[figma]"), "context reaches the agent")
    assert.equal(cleared, true, "accepted unchanged words must relinquish the editor")
    assert.equal(textarea.value, "", "another Enter must not repeat the accepted prompt")
  })
}
