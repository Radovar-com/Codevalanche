/**
 * Opening a file keeps you in your conversation (bug hunt item 7).
 *
 * Four separate copies of `buildStudioCodePathHref` and eight `router.push`
 * calls in the file editor all built `/studio?workspaceId=…&path=…&tab=code`
 * and left `conversationId` off. `resolveCodevalancheStudioConversationRoute`
 * reads a missing conversation id as "pick one for me" and answers `default`
 * or the first conversation in the list — so clicking a path in the transcript
 * of conversation C, or saving/creating/duplicating/deleting a file while C
 * was open, could put the user in a different conversation entirely.
 *
 * The first case below is the hazard itself, proven against the real resolver.
 * The rest prove that every file route now carries the conversation.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"

import { buildCodevalancheStudioFileRoute } from "../../app/studio/_components/codevalancheStudioFileRoute.ts"
import { formatAssistantMessageMarkdown } from "../../app/studio/_components/chatMessageMarkdown.ts"
import { resolveCodevalancheStudioConversationRoute } from "../../app/studio/codevalancheStudioRouteResolution.ts"

const REPO_ROOT = process.cwd()

function read(relative: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relative), "utf8").replace(/\r\n/g, "\n")
}

function conversationIdOf(href: string): string | undefined {
  return new URL(href, "https://local.invalid").searchParams.get("conversationId") ?? undefined
}

const CONVERSATIONS = [{ id: "default" }, { id: "conv-a" }, { id: "conv-b" }]

test("a file route with no conversation id silently resolves to another conversation", () => {
  // This is the defect, stated as an executable fact about the real resolver.
  const routeWithout = buildCodevalancheStudioFileRoute({
    workspaceId: "ws-1",
    conversationId: null,
    path: "src/app.ts",
    tab: "code",
  })
  assert.equal(conversationIdOf(routeWithout), undefined)
  assert.deepEqual(
    resolveCodevalancheStudioConversationRoute({
      conversations: CONVERSATIONS,
      requestedConversationId: conversationIdOf(routeWithout),
    }),
    { kind: "selected", conversationId: "default" },
    "an omitted id is not neutral: it picks a conversation for the user",
  )
})

test("a file route built with the open conversation keeps it end to end", () => {
  const route = buildCodevalancheStudioFileRoute({
    workspaceId: "ws-1",
    conversationId: "conv-b",
    path: "src/app.ts",
    tab: "code",
  })
  assert.equal(
    route,
    "/studio?workspaceId=ws-1&conversationId=conv-b&path=src%2Fapp.ts&tab=code",
  )
  assert.deepEqual(
    resolveCodevalancheStudioConversationRoute({
      conversations: CONVERSATIONS,
      requestedConversationId: conversationIdOf(route),
    }),
    { kind: "selected", conversationId: "conv-b" },
  )
})

test("the builder omits what it was not given and encodes what it was", () => {
  assert.equal(
    buildCodevalancheStudioFileRoute({ workspaceId: "ws 1", conversationId: "  " }),
    "/studio?workspaceId=ws%201",
  )
  assert.equal(
    buildCodevalancheStudioFileRoute({
      workspaceId: "ws-1",
      conversationId: "conv-a",
      path: null,
      tab: "code",
    }),
    "/studio?workspaceId=ws-1&conversationId=conv-a&tab=code",
  )
  assert.equal(
    buildCodevalancheStudioFileRoute({
      workspaceId: "ws-1",
      conversationId: "conv-a",
      path: "docs/a b&c.md",
      tab: "preview",
    }),
    "/studio?workspaceId=ws-1&conversationId=conv-a&path=docs%2Fa%20b%26c.md&tab=preview",
  )
})

test("assistant file links, explicit and bare, carry the conversation they were written in", () => {
  const explicit = formatAssistantMessageMarkdown(
    "See [the router](app/studio/page.tsx) for details.",
    "ws-1",
    { conversationId: "conv-b" },
  )
  const explicitHref = /\((\/studio\?[^)]+)\)/.exec(explicit)?.[1]
  assert.ok(explicitHref, "an explicit markdown link to a workspace path must become a studio link")
  assert.equal(conversationIdOf(explicitHref), "conv-b")

  const bare = formatAssistantMessageMarkdown(
    "I changed app/studio/page.tsx:41 for you.",
    "ws-1",
    { conversationId: "conv-b" },
  )
  const bareHref = /\((\/studio\?[^)]+)\)/.exec(bare)?.[1]
  assert.ok(bareHref, "a bare workspace path in prose must become a studio link")
  assert.equal(conversationIdOf(bareHref), "conv-b")

  // No conversation named, no invented one: the link is still built, and the
  // omission is visible rather than papered over with a guessed id.
  const anonymous = formatAssistantMessageMarkdown("app/studio/page.tsx changed.", "ws-1")
  const anonymousHref = /\((\/studio\?[^)]+)\)/.exec(anonymous)?.[1]
  assert.ok(anonymousHref)
  assert.equal(conversationIdOf(anonymousHref), undefined)
})

test("the file editor builds every route through the shared builder", () => {
  const container = read("app/studio/_components/containers/FileEditorContainer.tsx")
  assert.doesNotMatch(
    container,
    /`\/studio\?workspaceId=/,
    "no hand-spelled studio route may survive in the file editor",
  )
  assert.match(container, /conversationId: string \| null/)
  assert.match(container, /conversationId: input\.conversationId,/)
  // Seven navigations: select, accept an external delete, save a conflict copy,
  // create, duplicate/rename, delete, and closing the Files pane's tab on screen
  // (owner, 14 Oct 2026: the pane's header shows the open files as tabs). The
  // old tab href went with the unrendered tab strip in item 17.
  assert.equal(
    (container.match(/fileRoute\(\{/g) ?? []).length,
    7,
    "every editor navigation must go through the builder",
  )

  const shell = read("app/studio/_components/CodevalancheStudioShell.tsx")
  assert.match(
    shell,
    /conversationId: effectiveSelectedConversationId \|\| null,/,
    "the shell must hand the editor the conversation that is actually open",
  )
})

test("every transcript surface that links to a file is given the conversation", () => {
  const chatPanel = readCodevalancheStudioChatPanelSource()
  const transcriptRows = read("app/studio/_components/codevalancheStudioChatTranscriptRow.tsx")
  assert.equal(
    (`${chatPanel}\n${transcriptRows}`.match(/<ChatMessage\n\s*conversationId=\{input\.conversationId\}/g) ?? []).length,
    5,
    "all five transcript message sites must pass the conversation",
  )
  assert.match(
    chatPanel,
    /<AgentActivityLedger\n\s*report=\{input\.activityLedger\}\n\s*conversationId=\{input\.conversationId\}/,
  )

  const timeline = read("app/studio/_components/CodevalancheStudioChatTimeline.tsx")
  assert.match(timeline, /<AssistantMessageBody\n\s*conversationId=\{input\.conversationId\}/)
  assert.match(timeline, /<ChangedFilesCard[\s\S]*?conversationId=\{input\.conversationId\}/)
  assert.match(timeline, /buildRecoveryDeepLinkModel\(\{[\s\S]*?conversationId: input\.conversationId,/)

  for (const relative of [
    "app/studio/_components/CodevalancheStudioChangedFilesCard.tsx",
    "app/studio/_components/CodevalancheStudioChatRecoveryCards.tsx",
    "app/studio/_components/CodevalancheStudioAgentActivityLedger.tsx",
    "app/studio/_components/chatMessageMarkdown.ts",
  ]) {
    assert.doesNotMatch(
      read(relative),
      /`\/studio\?workspaceId=\$\{encodeURIComponent\(workspaceId\)\}&path=/,
      `${relative} must not spell a conversation-less file route`,
    )
  }
})

// Audit UI-25 (26 Sep): the changed-files card's "View preview" link keeps the
// conversation; it was the one hand-spelled studio route left in the card.
test("the changed-files card's View preview keeps the conversation being read", () => {
  const card = read("app/studio/_components/CodevalancheStudioChangedFilesCard.tsx")
  assert.doesNotMatch(card, /`\/studio\?workspaceId=/, "no hand-spelled studio route may survive in the card")
  assert.match(card, /buildCodevalancheStudioFileRoute\(\{\s*workspaceId: input\.workspaceId,\s*conversationId: input\.conversationId,\s*tab: "preview",\s*\}\)/)
})
