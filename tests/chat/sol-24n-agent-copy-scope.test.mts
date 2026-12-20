// SOL-24n 0010: the URL helper adds the open conversation only to the project's
// own Git, Files, Studio files and pull request routes, and the file tree read
// becomes a different question when the open conversation changes.
import assert from "node:assert/strict"
import test from "node:test"

import {
  scopeCodevalancheAgentCopyUrl,
  setCodevalancheStudioAgentCopyScope,
} from "../../app/studio/_components/codevalancheStudioAgentCopyScope.ts"
import { buildStudioWorkspaceFilesRequest } from "../../app/studio/_components/containers/studioWorkspaceFilesRequest.ts"

test("SOL-24n 0010: project Git, Files and pull request URLs carry the open conversation", () => {
  setCodevalancheStudioAgentCopyScope("ws 1", "conv/1")
  const w = `/api/codevalanche/workspaces/${encodeURIComponent("ws 1")}`
  assert.equal(scopeCodevalancheAgentCopyUrl(`${w}/git`), `${w}/git?agentConversationId=conv%2F1`)
  assert.equal(scopeCodevalancheAgentCopyUrl(`${w}/git?view=activity-git`), `${w}/git?view=activity-git&agentConversationId=conv%2F1`)
  assert.equal(scopeCodevalancheAgentCopyUrl(`${w}/files/a.txt#x`), `${w}/files/a.txt?agentConversationId=conv%2F1#x`)
  assert.equal(scopeCodevalancheAgentCopyUrl(`${w}/studio-files?path=a`), `${w}/studio-files?path=a&agentConversationId=conv%2F1`)
  assert.equal(scopeCodevalancheAgentCopyUrl(`${w}/pull-requests/7`), `${w}/pull-requests/7?agentConversationId=conv%2F1`)
  setCodevalancheStudioAgentCopyScope(null, null)
})

test("SOL-24n 0010: other routes, other projects and no open conversation stay as they were", () => {
  setCodevalancheStudioAgentCopyScope("ws", "conv")
  for (const url of [
    "/api/codevalanche/workspaces/ws/studio-panels",
    "/api/codevalanche/workspaces/ws/gitx",
    "/api/codevalanche/workspaces/other/git",
    "/api/codevalanche/runs/ws/git",
  ]) assert.equal(scopeCodevalancheAgentCopyUrl(url), url)
  setCodevalancheStudioAgentCopyScope(null, null)
  assert.equal(scopeCodevalancheAgentCopyUrl("/api/codevalanche/workspaces/ws/git"), "/api/codevalanche/workspaces/ws/git")
})

test("SOL-24n 0010: the file tree read follows the open conversation", () => {
  const payload = { workspace: { id: "ws" }, filesRequestUrl: "/api/codevalanche/workspaces/ws/studio-files", selectedPathRequested: false } as never
  const project = buildStudioWorkspaceFilesRequest(payload, 0)
  const copy = buildStudioWorkspaceFilesRequest(payload, 0, "agent-1")
  assert.equal(project?.url, "/api/codevalanche/workspaces/ws/studio-files")
  assert.equal(copy?.url, "/api/codevalanche/workspaces/ws/studio-files?agentConversationId=agent-1")
  assert.notEqual(project?.identity, copy?.identity)
  assert.deepEqual(buildStudioWorkspaceFilesRequest(payload, 0, null), project)
})
