import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_CONVERSATION_IMPORT_PROVENANCE_ENDPOINT,
  CODEVALANCHE_CONVERSATION_IMPORT_SYNC_ENDPOINT,
  buildConversationImportMenuItem,
  buildConversationImportProvenancePath,
  buildConversationImportSyncOutcomeMessage,
  buildConversationImportSyncRequestBody,
  conversationImportSourceFallbackLabel,
  readConversationImportProvenanceReceipt,
  readConversationImportSyncReceipt,
  resolveConversationImportSyncFailureMessage,
  type ConversationImportProvenanceView,
  type ImportedConversationUpdate,
} from "../../app/studio/_components/codevalancheConversationImportSyncModel.ts"
import { createCodevalancheStudioMessage } from "../../lib/localization/codevalancheStudioLocalization.ts"

function makeProvenance(patch: Partial<ConversationImportProvenanceView> = {}): ConversationImportProvenanceView {
  return {
    sourceId: "claude-code",
    sourceLabel: "Claude Code",
    externalId: "session-1",
    workspaceId: "workspace-1",
    conversationId: "conversation-1",
    tracking: true,
    generation: 1,
    hasLocalMessages: false,
    pendingUpstreamMessageCount: 0,
    lastSyncAt: "2026-08-11T09:00:00.000Z",
    trackingConversationId: "conversation-1",
    supportsForceSync: true,
    ...patch,
  }
}

function makeResult(patch: Partial<ImportedConversationUpdate> = {}): ImportedConversationUpdate {
  return {
    outcome: "up_to_date",
    messagesImported: 0,
    trackingConversationId: "conversation-1",
    forkedConversationId: null,
    forkedTitle: null,
    error: null,
    ...patch,
  }
}

test("only explicit absence is cacheable and conflicting provenance cannot enable sync", () => {
  const read = (body: unknown) => readConversationImportProvenanceReceipt(body, "workspace-1", "conversation-1")
  assert.equal(read({ ok: true, provenance: null }), null)
  assert.equal(read({ sourceId: "cursor", conversationId: "conversation-1" })?.sourceId, "cursor")
  assert.deepEqual(read({ ok: true, provenance: makeProvenance() }), makeProvenance())
  for (const body of [{ ok: true }, { ok: true, error: "failed", provenance: makeProvenance() },
    { ok: true, provenance: { ...makeProvenance(), hasLocalMessages: "true" } },
    makeProvenance({ trackingConversationId: "other" }), makeProvenance({ workspaceId: "other" })]) {
    assert.equal(read(body), undefined)
  }
})

test("only coherent sync receipts may report success, refresh or navigate", () => {
  const read = (result: unknown, extra = {}) => readConversationImportSyncReceipt({ ok: true, result, ...extra }, "conversation-1")
  const fast = makeResult({ outcome: "fast_forwarded", messagesImported: 4 })
  const fork = makeResult({ outcome: "forked", trackingConversationId: "new", forkedConversationId: "new" })
  for (const result of [makeResult(), fast, fork, makeResult({ outcome: "not_imported", error: "refused",
    trackingConversationId: "\ud800" }), makeResult({ outcome: "future" })]) assert.deepEqual(read(result), result)
  for (const result of [{ ...fast, trackingConversationId: "other" }, { ...fast, error: "failed" },
    { ...fast, forkedConversationId: "other" }, { ...fork, forkedConversationId: "other" },
    { ...fork, forkedConversationId: null }, { ...fork, forkedConversationId: "conversation-1", trackingConversationId: "conversation-1" },
    makeResult({ messagesImported: 1 })]) assert.equal(read(result), null)
  for (const extra of [{ error: "failed" }, { errorCode: "changed" }]) assert.equal(read(fast, extra), null)
})

test("endpoints match the per-conversation import contract", () => {
  assert.equal(CODEVALANCHE_CONVERSATION_IMPORT_PROVENANCE_ENDPOINT, "/api/codevalanche-desktop/import/conversation")
  assert.equal(CODEVALANCHE_CONVERSATION_IMPORT_SYNC_ENDPOINT, "/api/codevalanche-desktop/import/conversation/sync")
})

test("provenance path carries both ids and encodes them", () => {
  assert.equal(
    buildConversationImportProvenancePath({ workspaceId: "ws-1", conversationId: "conv-1" }),
    "/api/codevalanche-desktop/import/conversation?workspaceId=ws-1&conversationId=conv-1",
  )
  assert.equal(
    buildConversationImportProvenancePath({ workspaceId: "ws/1 a", conversationId: "c&d=e" }),
    "/api/codevalanche-desktop/import/conversation?workspaceId=ws%2F1%20a&conversationId=c%26d%3De",
  )
  // The upstream peek costs the server a file read, so it is opt-in and absent
  // by default: only the surface that renders a count may ask for it.
  assert.equal(
    buildConversationImportProvenancePath({ workspaceId: "ws-1", conversationId: "conv-1", checkUpstream: false }),
    "/api/codevalanche-desktop/import/conversation?workspaceId=ws-1&conversationId=conv-1",
  )
  assert.equal(
    buildConversationImportProvenancePath({ workspaceId: "ws-1", conversationId: "conv-1", checkUpstream: true }),
    "/api/codevalanche-desktop/import/conversation?workspaceId=ws-1&conversationId=conv-1&checkUpstream=1",
  )
  assert.deepEqual(
    buildConversationImportSyncRequestBody({ workspaceId: "ws-1", conversationId: "conv-1" }),
    { workspaceId: "ws-1", conversationId: "conv-1" },
  )
})

test("an older reply without every field claims nothing it did not say", () => {
  const read = (body: unknown) => readConversationImportProvenanceReceipt(body, "ws-1", "conv-2")
  const bare = read({ sourceId: "cursor", conversationId: "conv-2" })
  // A missing label falls back to the same name Settings -> Import shows.
  assert.equal(bare?.sourceLabel, "Cursor")
  assert.equal(bare?.trackingConversationId, "conv-2")
  assert.equal(bare?.lastSyncAt, null)
  assert.equal(bare?.tracking, false)
  assert.equal(bare?.supportsForceSync, false)
  assert.equal(bare?.pendingUpstreamMessageCount, 0)
  // An unknown source id survives and names itself rather than vanishing.
  assert.equal(read({ ok: true, provenance: { sourceId: "made-up-source" } })?.sourceLabel, "made-up-source")
  assert.equal(conversationImportSourceFallbackLabel("zcode"), "ZCode")
  assert.equal(conversationImportSourceFallbackLabel("chatgpt-export"), "ChatGPT export")
})

test("provenance that names no source or breaks a field is not read as anything", () => {
  const read = (body: unknown) => readConversationImportProvenanceReceipt(body, "ws-1", "conv-1")
  const row = makeProvenance({ workspaceId: "ws-1", conversationId: "conv-1", trackingConversationId: "conv-1" })
  assert.deepEqual(read({ ok: true, provenance: row }), row)
  for (const body of [null, "nope", [1, 2], undefined, { ok: false, error: "engine offline" }, { ok: true, provenance: { sourceId: "  " } }]) {
    assert.equal(read(body), undefined)
  }
  for (const broken of [{ tracking: "yes" }, { supportsForceSync: 1 }, { generation: -4 }, { pendingUpstreamMessageCount: 7.9 }, { conversationId: 42 }]) {
    assert.equal(read({ ok: true, provenance: { ...row, ...broken } }), undefined, JSON.stringify(broken))
  }
})

test("a sync reply that cannot be read is no result, and a refusal keeps its own words", () => {
  const read = (body: unknown) => readConversationImportSyncReceipt(body, "conversation-1")
  for (const body of ["nope", { ok: true }, { ok: true, result: { outcome: 7, messagesImported: "many" } }]) assert.equal(read(body), null)
  assert.equal(resolveConversationImportSyncFailureMessage({ ok: false, error: "source app is running" }), "source app is running")
  assert.deepEqual(resolveConversationImportSyncFailureMessage("nope"), createCodevalancheStudioMessage("studio.remaining.import.syncFailed"))
})

test("menu item is absent without provenance and live for a tracking mirror", () => {
  assert.equal(buildConversationImportMenuItem(null), null)
  assert.deepEqual(buildConversationImportMenuItem(makeProvenance()), {
    label: "Sync from Claude Code",
    disabled: false,
    disabledReason: null,
  })
})

test("menu item counts pending upstream messages", () => {
  assert.deepEqual(
    buildConversationImportMenuItem(makeProvenance({ pendingUpstreamMessageCount: 12 })),
    { label: "Sync from Claude Code (12 new)", disabled: false, disabledReason: null },
  )
})

test("menu item is disabled and explains itself when force sync is unsupported", () => {
  assert.deepEqual(
    buildConversationImportMenuItem(makeProvenance({
      sourceId: "chatgpt-export",
      sourceLabel: "ChatGPT export",
      pendingUpstreamMessageCount: 5,
      supportsForceSync: false,
    })),
    {
      // No "(5 new)" on a dead item: those messages cannot arrive this way.
      label: "Sync from ChatGPT export",
      disabled: true,
      disabledReason:
        "A ChatGPT export cannot be re-read one conversation at a time. Re-import the export file from Settings → Import.",
    },
  )
  assert.deepEqual(
    buildConversationImportMenuItem(makeProvenance({ supportsForceSync: false })),
    {
      label: "Sync from Claude Code",
      disabled: true,
      disabledReason: "Codevalanche cannot re-read this conversation from Claude Code on this PC.",
    },
  )
})

test("menu item disappears once the user has written in the conversation", () => {
  // Owner rule: syncing a conversation the user continued means nothing — the
  // source app's thread carries on in its own conversation — so the option is
  // not offered at all rather than offered and then explained away.
  assert.equal(buildConversationImportMenuItem(makeProvenance({ hasLocalMessages: true })), null)
  // Still absent while it technically still tracks upstream.
  assert.equal(
    buildConversationImportMenuItem(makeProvenance({
      hasLocalMessages: true,
      tracking: true,
      pendingUpstreamMessageCount: 4,
    })),
    null,
  )
  // A released copy is claimed by definition: same silence.
  assert.equal(
    buildConversationImportMenuItem(makeProvenance({ tracking: false, trackingConversationId: "conv-9" })),
    null,
  )
  assert.equal(
    buildConversationImportMenuItem(makeProvenance({
      tracking: false,
      trackingConversationId: "",
      supportsForceSync: false,
    })),
    null,
  )
})

test("menu item survives an empty source label", () => {
  assert.equal(
    buildConversationImportMenuItem(makeProvenance({ sourceLabel: "   " }))?.label,
    "Sync from the source app",
  )
})

test("outcome wording never calls a fork a sync", () => {
  assert.equal(
    buildConversationImportSyncOutcomeMessage(makeResult({ outcome: "fast_forwarded", messagesImported: 4 }), "Claude Code"),
    "Synced 4 new messages from Claude Code.",
  )
  assert.equal(
    buildConversationImportSyncOutcomeMessage(makeResult({ outcome: "fast_forwarded", messagesImported: 1 }), "Claude Code"),
    "Synced 1 new message from Claude Code.",
  )
  assert.equal(
    buildConversationImportSyncOutcomeMessage(
      makeResult({ outcome: "forked", forkedConversationId: "conv-2", forkedTitle: "Refactor the parser" }),
      "Cursor",
    ),
    'Your local changes were kept. Cursor continues in "Refactor the parser".',
  )
  assert.equal(
    buildConversationImportSyncOutcomeMessage(makeResult({ outcome: "forked", forkedConversationId: "conv-2" }), "Cursor"),
    "Your local changes were kept. Cursor continues in a new conversation.",
  )
  assert.equal(
    buildConversationImportSyncOutcomeMessage(makeResult({ outcome: "up_to_date" }), "Codex"),
    "Already up to date with Codex.",
  )
  assert.equal(
    buildConversationImportSyncOutcomeMessage(makeResult({ outcome: "released" }), "Codex"),
    "This copy no longer follows Codex.",
  )
})

test("outcome wording prefers the server error and otherwise stays honest", () => {
  assert.equal(
    buildConversationImportSyncOutcomeMessage(
      makeResult({ outcome: "source_unavailable", error: "Cursor's database is locked." }),
      "Cursor",
    ),
    "Cursor's database is locked.",
  )
  assert.equal(
    buildConversationImportSyncOutcomeMessage(makeResult({ outcome: "source_unavailable" }), "Cursor"),
    "Codevalanche could not read this conversation from Cursor.",
  )
  assert.equal(
    buildConversationImportSyncOutcomeMessage(makeResult({ outcome: "not_imported" }), "Cursor"),
    "This conversation was not imported from another app.",
  )
  assert.equal(
    buildConversationImportSyncOutcomeMessage(makeResult({ outcome: "not_imported", error: "no record" }), "Cursor"),
    "no record",
  )
  // An outcome Codevalanche could not read reports that, instead of a happy path.
  assert.equal(
    buildConversationImportSyncOutcomeMessage(makeResult({ outcome: "" }), "Cursor"),
    "Codevalanche could not tell what syncing from Cursor did.",
  )
  assert.equal(
    buildConversationImportSyncOutcomeMessage(makeResult({ outcome: "brand_new_outcome" }), ""),
    "Codevalanche could not tell what syncing from the source app did.",
  )
})
