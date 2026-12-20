import assert from "node:assert/strict"
import test from "node:test"

import {
  CodevalancheStudioConversationRequestError,
  fetchWorkspaceConversationList,
} from "../../app/studio/_components/codevalancheStudioConversationData.ts"

test("conversation list preserves authentication failures instead of pretending the list is empty", async () => {
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: false,
    error: "Codevalanche identity provider rejected the request.",
  }), {
    status: 401,
    headers: { "content-type": "application/json" },
  })
  try {
    await assert.rejects(
      () => fetchWorkspaceConversationList({
        workspaceId: "workspace-a",
        signal: new AbortController().signal,
      }),
      (error) => error instanceof CodevalancheStudioConversationRequestError
        && error.status === 401
        && error.kind === "authentication",
    )
  } finally {
    globalThis.fetch = previousFetch
  }
})

test("an actual missing conversation resource remains distinguishable from authentication", async () => {
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: false,
    error: "Conversation not found.",
  }), {
    status: 404,
    headers: { "content-type": "application/json" },
  })
  try {
    await assert.rejects(
      () => fetchWorkspaceConversationList({
        workspaceId: "missing-workspace",
        signal: new AbortController().signal,
      }),
      (error) => error instanceof CodevalancheStudioConversationRequestError
        && error.status === 404
        && error.kind === "not_found",
    )
  } finally {
    globalThis.fetch = previousFetch
  }
})
