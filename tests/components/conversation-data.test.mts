import assert from "node:assert/strict"
import test from "node:test"

import {
  buildConversationSearchReportKey,
  buildCrossWorkspaceSearchResults,
  buildWorkspaceConversationApiPath,
} from "../../app/studio/_components/codevalancheStudioConversationData.ts"
import type { CodevalancheWorkspaceConversationSummary } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheWorkspaceConversationEntry } from "../../lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheWorkspaceSummary } from "../../lib/codevalanche/workspace/workspaceTypes.ts"

test("conversation search reports are keyed by workspace and conversation", () => {
  const currentWorkspace = workspace("workspace/current", "Current project")
  const otherWorkspace = workspace("workspace/other", "Other project")
  const currentConversation = conversation(currentWorkspace.id, "default", "General", "2026-06-15T10:00:00.000Z")
  const otherConversation = conversation(otherWorkspace.id, "default", "General", "2026-06-15T09:00:00.000Z")

  const results = buildCrossWorkspaceSearchResults({
    workspaceConversations: [
      { workspace: currentWorkspace, conversations: [currentConversation] },
      { workspace: otherWorkspace, conversations: [otherConversation] },
    ],
    reports: {
      [buildConversationSearchReportKey(currentWorkspace.id, currentConversation.id)]: {
        entries: [entry("current-hit", "Tighten billing copy in the current project.")],
      },
      [buildConversationSearchReportKey(otherWorkspace.id, otherConversation.id)]: {
        entries: [entry("other-hit", "Audit billing copy in the other project.")],
      },
    },
    query: "billing",
  })

  assert.equal(results.length, 2)
  assert.equal(
    results.find((result) => result.workspace.id === currentWorkspace.id)?.matchedEntryId,
    "current-hit",
  )
  assert.equal(
    results.find((result) => result.workspace.id === otherWorkspace.id)?.matchedEntryId,
    "other-hit",
  )
})

test("conversation search can return a recent matching chat before every report is loaded", () => {
  const currentWorkspace = workspace("workspace/current", "Current project")
  const matchingConversation = conversation(
    currentWorkspace.id,
    "banking",
    "Construiește prima versiune",
    "2026-06-18T14:00:00.000Z",
  )
  const unloadedConversation = conversation(
    currentWorkspace.id,
    "older",
    "New conversation",
    "2026-06-18T13:00:00.000Z",
  )

  const results = buildCrossWorkspaceSearchResults({
    workspaceConversations: [
      { workspace: currentWorkspace, conversations: [matchingConversation, unloadedConversation] },
    ],
    reports: {
      [buildConversationSearchReportKey(currentWorkspace.id, matchingConversation.id)]: {
        entries: [entry("banking-hit", "Vreau sa construiesc un ecran de transfer bancar mobil.")],
      },
    },
    query: "transfer bancar",
  })

  assert.equal(results.length, 1)
  assert.equal(results[0]?.conversation.id, "banking")
  assert.equal(results[0]?.matchedEntryId, "banking-hit")
})

test("conversation search is Romanian diacritic-insensitive", () => {
  const currentWorkspace = workspace("workspace/current", "Current project")
  const currentConversation = conversation(currentWorkspace.id, "salon", "Salon MVP", "2026-06-18T14:00:00.000Z")

  const results = buildCrossWorkspaceSearchResults({
    workspaceConversations: [
      { workspace: currentWorkspace, conversations: [currentConversation] },
    ],
    reports: {
      [buildConversationSearchReportKey(currentWorkspace.id, currentConversation.id)]: {
        entries: [entry("salon-hit", "Nu include plăți. Vreau doar programări, clienți și notificări.")],
      },
    },
    query: "plati programari",
  })

  assert.equal(results.length, 1)
  assert.equal(results[0]?.matchedEntryId, "salon-hit")
})

test("conversation helpers encode workspace and conversation route segments", () => {
  assert.equal(
    buildConversationSearchReportKey("workspace/current", "default"),
    "workspace%2Fcurrent:default",
  )
  assert.equal(
    buildWorkspaceConversationApiPath("workspace/current", "chat/one"),
    "/api/codevalanche/workspaces/workspace%2Fcurrent/conversations/chat%2Fone",
  )
})

function workspace(id: string, name: string): CodevalancheWorkspaceSummary {
  return {
    id,
    tenantId: "tenant",
    ownerId: "owner",
    name,
    slug: id.replace(/[^a-z0-9]+/gi, "-"),
    templateId: "general_code_project",
    fidelityMode: "balanced",
    createdAt: "2026-06-15T00:00:00.000Z",
    updatedAt: "2026-06-15T00:00:00.000Z",
    gitInitialized: false,
    latestCommitSha: null,
    projectContextId: null,
    rootDir: "C:/tmp/project",
  }
}

function conversation(
  workspaceId: string,
  id: string,
  title: string,
  updatedAt: string,
): CodevalancheWorkspaceConversationSummary {
  return {
    id,
    workspaceId,
    title,
    pinned: false,
    archived: false,
    createdAt: "2026-06-15T00:00:00.000Z",
    updatedAt,
    lastRunId: null,
    lastActivityId: null,
    readAt: null,
    forkedFromConversationId: null,
    forkedFromRunId: null,
    forkedFromMessageId: null,
    forkedAt: null,
  }
}

function entry(id: string, body: string): CodevalancheWorkspaceConversationEntry {
  return {
    id,
    kind: "agent",
    title: "Assistant",
    body,
    status: "success",
    changedPaths: [],
    changedFiles: [],
    changedFileDiffs: [],
    coordinationFileDiffs: [],
    relatedId: null,
    createdAt: "2026-06-15T00:00:00.000Z",
  }
}
