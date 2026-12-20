import assert from "node:assert/strict"
import test from "node:test"

import {
  CONVERSATION_IMPORT_SYNC_FAILED_MESSAGE,
  CODEVALANCHE_CONVERSATION_IMPORT_PROVENANCE_ENDPOINT,
  CODEVALANCHE_CONVERSATION_IMPORT_SYNC_ENDPOINT,
  buildConversationImportMenuItem,
  buildConversationImportProvenancePath,
  buildConversationImportSyncOutcomeMessage,
  buildConversationImportSyncRequestBody,
  conversationImportSourceFallbackLabel,
  normalizeConversationImportProvenance,
  normalizeConversationImportSyncResult,
  type ConversationImportProvenanceView,
  type ConversationImportSyncResultView,
} from "../../app/studio/_components/codevalancheConversationImportSyncModel.ts"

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

function makeResult(patch: Partial<ConversationImportSyncResultView> = {}): ConversationImportSyncResultView {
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

test("provenance normalization reads the envelope and a bare record", () => {
  const fromEnvelope = normalizeConversationImportProvenance({
    ok: true,
    provenance: {
      sourceId: "codex",
      sourceLabel: "Codex",
      externalId: "rollout-9",
      workspaceId: "ws-1",
      conversationId: "conv-1",
      tracking: true,
      generation: 2,
      hasLocalMessages: true,
      pendingUpstreamMessageCount: 4,
      lastSyncAt: "2026-08-11T09:00:00.000Z",
      trackingConversationId: "conv-1",
      supportsForceSync: true,
    },
  })
  assert.equal(fromEnvelope?.sourceId, "codex")
  assert.equal(fromEnvelope?.pendingUpstreamMessageCount, 4)
  assert.equal(fromEnvelope?.generation, 2)
  assert.equal(fromEnvelope?.hasLocalMessages, true)

  const bare = normalizeConversationImportProvenance({ sourceId: "cursor", conversationId: "conv-2" })
  assert.equal(bare?.sourceId, "cursor")
  // A missing label falls back to the same name Settings -> Import shows.
  assert.equal(bare?.sourceLabel, "Cursor")
  // Nothing else known, so nothing else is claimed.
  assert.equal(bare?.trackingConversationId, "conv-2")
  assert.equal(bare?.lastSyncAt, null)
})

test("provenance normalization returns null for every not-imported shape", () => {
  assert.equal(normalizeConversationImportProvenance({ ok: true, provenance: null }), null)
  assert.equal(normalizeConversationImportProvenance({ ok: false, error: "engine offline" }), null)
  assert.equal(normalizeConversationImportProvenance(null), null)
  assert.equal(normalizeConversationImportProvenance("nope"), null)
  assert.equal(normalizeConversationImportProvenance([1, 2]), null)
  assert.equal(normalizeConversationImportProvenance(undefined), null)
  // No source id means no provenance: a badge without a source names nothing.
  assert.equal(normalizeConversationImportProvenance({ ok: true, provenance: { sourceId: "  " } }), null)
})

test("provenance normalization is fail-closed on booleans and counts", () => {
  const junk = normalizeConversationImportProvenance({
    ok: true,
    provenance: {
      sourceId: "made-up-source",
      tracking: "yes",
      supportsForceSync: 1,
      hasLocalMessages: "true",
      generation: -4,
      pendingUpstreamMessageCount: 7.9,
      lastSyncAt: "   ",
      conversationId: 42,
    },
  })
  assert.ok(junk)
  // Only a literal true counts; a truthy string never enables a sync.
  assert.equal(junk.tracking, false)
  assert.equal(junk.supportsForceSync, false)
  assert.equal(junk.hasLocalMessages, false)
  assert.equal(junk.generation, 0)
  assert.equal(junk.pendingUpstreamMessageCount, 7)
  assert.equal(junk.lastSyncAt, null)
  assert.equal(junk.conversationId, "")
  // An unknown source id survives and names itself rather than vanishing.
  assert.equal(junk.sourceLabel, "made-up-source")
  assert.equal(conversationImportSourceFallbackLabel("made-up-source"), "made-up-source")
  assert.equal(conversationImportSourceFallbackLabel("zcode"), "ZCode")
  assert.equal(conversationImportSourceFallbackLabel("chatgpt-export"), "ChatGPT export")
})

test("sync result normalization covers both branches and junk", () => {
  const ok = normalizeConversationImportSyncResult({
    ok: true,
    result: {
      outcome: "forked",
      messagesImported: 3,
      trackingConversationId: "conv-2",
      forkedConversationId: "conv-2",
      forkedTitle: "Refactor the parser",
      error: null,
    },
  })
  assert.equal(ok.ok, true)
  if (!ok.ok) return
  assert.equal(ok.result.outcome, "forked")
  assert.equal(ok.result.forkedConversationId, "conv-2")

  const refused = normalizeConversationImportSyncResult({ ok: false, error: "source app is running" })
  assert.equal(refused.ok, false)
  if (!refused.ok) assert.equal(refused.error, "source app is running")

  const junk = normalizeConversationImportSyncResult("nope")
  assert.equal(junk.ok, false)
  if (!junk.ok) assert.equal(junk.error, CONVERSATION_IMPORT_SYNC_FAILED_MESSAGE)

  // An unreadable result stays readable: no outcome is invented.
  const empty = normalizeConversationImportSyncResult({ ok: true })
  assert.equal(empty.ok, true)
  if (!empty.ok) return
  assert.equal(empty.result.outcome, "")
  assert.equal(empty.result.messagesImported, 0)
  assert.equal(empty.result.forkedConversationId, null)
  assert.equal(empty.result.forkedTitle, null)
  assert.equal(empty.result.error, null)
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

test("every builder is total against a garbage-shaped result", () => {
  const garbage = normalizeConversationImportSyncResult({ ok: true, result: { outcome: 7, messagesImported: "many" } })
  assert.equal(garbage.ok, true)
  if (!garbage.ok) return
  assert.doesNotThrow(() => buildConversationImportSyncOutcomeMessage(garbage.result, "Claude Code"))
  assert.doesNotThrow(() => buildConversationImportMenuItem(normalizeConversationImportProvenance({})))
})
