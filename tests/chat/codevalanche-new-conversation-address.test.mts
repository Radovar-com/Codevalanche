/** The first message of a project opened by a link that names no conversation: `/studio?workspaceId=…`.
 * A refresh asked for by the send can show the new conversation before its run answers, and the page
 * then kept an address without it: Back, a reload or a shared link could open another conversation. */
import assert from "node:assert/strict"
import test from "node:test"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"

const NEW_TASK = { workspaceId: "ws", conversationId: DRAFT_WORKSPACE_CONVERSATION_ID, conversationKey: `ws:${DRAFT_WORKSPACE_CONVERSATION_ID}`, selectedPath: null, projectContext: null }
const CREATED = { ...NEW_TASK, conversationId: "created", conversationKey: "ws:created" }

/** Sends the first message, lets `meanwhile` move the page, then answers the run. */
async function firstMessage(t: test.TestContext, search: string, meanwhile: (keys: { active: { current: string } }) => void) {
  const scope = globalThis as { codevalancheDesktop?: unknown; window?: unknown }
  const previous = { desktop: scope.codevalancheDesktop, window: scope.window }
  scope.codevalancheDesktop = { enabled: true, source: "local-sidecar" }
  scope.window = Object.assign(new EventTarget(), { location: { pathname: "/studio", search } })
  t.after(() => { scope.codevalancheDesktop = previous.desktop; scope.window = previous.window })
  const active = { current: NEW_TASK.conversationKey }
  const routes: string[][] = []
  let answered: (() => void) | undefined
  const { actions, draft, ports } = createAgentChatSubmitFixture({ context: NEW_TASK, ports: {
    activeConversationKeyRef: active,
    router: { push: href => { routes.push(["push", href]) }, replace: href => { routes.push(["replace", href]) }, refresh: () => undefined },
    materializeDraftConversationForSubmit: async submitted => ({ draft: { ...submitted, conversationId: "created" }, runContext: CREATED }),
    runCodevalancheDesktopAgentProtocolDraft: (_draft, _context, options) => {
      answered = options.ensureSubmittedConversationRoute
      return new Promise<void>(() => undefined)
    },
  } })
  assert.equal(await actions.submitDraftAfterPermission({ draft, submittedModelId: draft.modelId, submittedModel: null,
    modelAuthorityTicket: ports.captureCurrentModelAuthorityTicket()!, isPermissionPolicyCurrent: () => true }), true)
  meanwhile({ active })
  assert.ok(answered)
  answered()
  return routes
}

test("a conversation a refresh already shows gets its address", async t => {
  const refreshed = ({ active }: { active: { current: string } }) => { active.current = CREATED.conversationKey }
  assert.deepEqual(await firstMessage(t, "?workspaceId=ws", refreshed), [["replace", "/studio?workspaceId=ws&conversationId=created"]])
  assert.deepEqual(await firstMessage(t, "", refreshed), [["replace", "/studio?workspaceId=ws&conversationId=created"]])
})

test("an address that names a conversation, or another project, is left alone", async t => {
  const refreshed = ({ active }: { active: { current: string } }) => { active.current = CREATED.conversationKey }
  assert.deepEqual(await firstMessage(t, "?workspaceId=ws&conversationId=created", refreshed), [])
  assert.deepEqual(await firstMessage(t, "?workspaceId=other", refreshed), [])
})

test("New task still opens the conversation, and another conversation on screen stays", async t => {
  assert.deepEqual(await firstMessage(t, "?workspaceId=ws", () => undefined), [["push", "/studio?workspaceId=ws&conversationId=created"]])
  assert.deepEqual(await firstMessage(t, "?workspaceId=ws", ({ active }) => { active.current = "ws:other" }), [])
})
