import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  projectCodevalancheRunMessagePart as oldProjectMessagePart,
} from "./fixtures/old-build-8621dea8d/projectionMessageParts.old.ts"
import { projectCodevalancheRunMessagePart } from "../lib/codevalanche/run-os/projectionMessageParts.ts"
import { conversationReportOmitted, conversationReportRow } from "../lib/generated/contracts/workspace-routes/conversation-rows.ts"
import {
  CODEVALANCHE_WORKSPACE_CONVERSATION_REPORT_ENTRY_LIMIT,
  boundWorkspaceConversationReportEntries,
} from "../lib/codevalanche/workspace/workspaceConversationEntryBound.ts"

/**
 * Lane P4 — upgrading an EXISTING profile, and what the build before this wave
 * does with the files this wave writes.
 *
 * A clean install proves nothing about an existing user, and a green upgrade
 * proves nothing about a user who downgrades. The suite is in two halves:
 *
 *   ROLLBACK. The reader from the installed 0.2.7187 (`8621dea8d`) is RUN,
 *   verbatim, against a document this build wrote. Vendored in
 *   `tests/fixtures/old-build-8621dea8d/` with its commit and file hash, because
 *   a claim about what an old build "would" do is not evidence.
 *
 *   INVARIANTS. The wave's durable-file delta against `8621dea8d` is exactly two
 *   things -- one new file (`mobile-bridge/settings.json` at version 2) and one
 *   omitted field (`payload.line` on `evidence.added`). Every other durable
 *   writer in the tree is byte-identical across those 141 commits. The pins below
 *   exist so a later lane cannot add a third without meeting this suite.
 *
 * #91 (owner, 11 Oct 2026): the phone's writes switch and the Node writer of
 * `mobile-bridge/settings.json` are retired. That file now has one writer, the
 * Rust authority, whose own tests pin its version-1 migration and keep the
 * retired `mobileWritesEnabled` field untouched for a downgrade.
 *
 * Scenario evidence that needs a real profile and a real server lives beside
 * these tests rather than inside them:
 * `_build/plan-20260912/p4/{profile,upgrade,interrupted,rollback}.json`,
 * produced by `scripts/plan-20260912/p4-*.mjs`.
 */

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "old-build-8621dea8d")

// ===========================================================================
// ROLLBACK: the installed build's reader, run against this build's files
// ===========================================================================

test("rollback: an evidence event this build writes without the duplicate `line` loses no content in the old projection", () => {
  // Lot 5B stopped writing `payload.line`, a byte-for-byte copy of
  // `payload.content` that accounted for 137,244,077 bytes of the owner's
  // journal. The question this lane must answer is what the OLD projection does
  // with an event that omits it.
  const event = {
    v: 1,
    seq: 41,
    runId: "run_p4",
    at: "2026-09-12T12:00:00.000Z",
    payloadV: 1,
  } as never
  const payload = {
    kind: "evidence.added",
    label: "tool stdout",
    uri: null,
    evidenceId: "ev_p4",
    evidenceType: "stream_json",
    toolCallId: "call_p4",
    capabilityId: "cap_p4",
    providerId: "codex",
    content: "the evidence body, which is the only copy now written",
  } as never

  const oldPart = oldProjectMessagePart(event, payload)
  const newPart = projectCodevalancheRunMessagePart(event, payload)

  // The old reader's metadata field goes undefined -- the honest statement of
  // the loss.
  assert.equal((oldPart?.metadata as Record<string, unknown> | undefined)?.line, undefined)
  // The new reader falls back to `content`, which is what `line` always was.
  assert.equal(
    (newPart?.metadata as Record<string, unknown> | undefined)?.line,
    "the evidence body, which is the only copy now written",
  )
  // What matters is that nothing else moved: the same kind, the same title, the
  // same evidence id, the same status. `metadata.line` had no reader in the old
  // build either, so the loss is a field, not content.
  assert.equal(oldPart?.kind, newPart?.kind)
  assert.equal(oldPart?.title, newPart?.title)
  assert.equal(oldPart?.relatedId, newPart?.relatedId)
  assert.equal(oldPart?.status, newPart?.status)

  // An event that still carries the field -- every event the installed build
  // wrote -- reads identically in both, so the 75,341 such events already in
  // the owner's journal are unaffected in either direction.
  const legacyPayload = { ...(payload as Record<string, unknown>), line: "the evidence body, which is the only copy now written" } as never
  assert.deepEqual(
    (oldProjectMessagePart(event, legacyPayload)?.metadata as Record<string, unknown> | undefined)?.line,
    (projectCodevalancheRunMessagePart(event, legacyPayload)?.metadata as Record<string, unknown> | undefined)?.line,
  )
})

test("rollback: the old conversation-report schema strips Lot 3b's three fields and keeps every entry", () => {
  // The old build's schema is this one without the three fields Lot 3b added.
  // `omit` reproduces it exactly, because a zod object strips unknown keys by
  // default -- which is precisely why the old build tolerates a new report.
  const newSchema = conversationReportRow.partial(conversationReportOmitted)
  const oldSchema = newSchema.omit({
    entryTotal: true,
    entryLimit: true,
    entriesTruncated: true,
  })
  const newReport = {
    workspaceId: "cws_p4",
    workspaceName: "P4",
    templateId: "general_code_project",
    readinessStatus: "pass",
    entries: [],
    entryTotal: 2000,
    entryLimit: null,
    entriesTruncated: false,
    promptPresets: [],
    generatedAt: "2026-09-12T12:00:00.000Z",
  }

  const parsed = oldSchema.parse(newReport)
  // Stripped, not rejected: an old importer reads a new export rather than
  // refusing it.
  assert.equal("entryTotal" in parsed, false)
  assert.equal("entriesTruncated" in parsed, false)
  assert.deepEqual(parsed.entries, [])
  // And the new schema keeps them, so the two differ by exactly those keys.
  const kept = newSchema.parse(newReport)
  assert.equal(kept.entryTotal, 2000)
  assert.equal(kept.entryLimit, null)
  assert.equal(kept.entriesTruncated, false)

  // The export a NEW build writes carries the whole thread (`entryLimit: null`),
  // so a downgraded build reading that archive gets MORE of the conversation
  // than its own export would have contained, not less.
  const wholeThread = boundWorkspaceConversationReportEntries(
    Array.from({ length: 2000 }, (_, index) => index),
    { entryLimit: null },
  )
  assert.equal(wholeThread.entries.length, 2000)
  assert.equal(wholeThread.truncated, false)
  const bounded = boundWorkspaceConversationReportEntries(
    Array.from({ length: 2000 }, (_, index) => index),
  )
  assert.equal(bounded.entryLimit, CODEVALANCHE_WORKSPACE_CONVERSATION_REPORT_ENTRY_LIMIT)
  assert.equal(bounded.entries.length, 80)
  assert.equal(bounded.entryTotal, 2000)
  assert.equal(bounded.truncated, true)
})

// ===========================================================================
// INVARIANTS the two halves of the bridge contract must share
// ===========================================================================

test("the evidence payload's duplicated `line` is optional, so the journal already on disk stays readable", () => {
  // The pin for Lot 5B's one durable change: `line` must stay DECLARED and
  // OPTIONAL. Removing the declaration would make the 75,341 events that carry
  // it in the owner's journal fail validation; making it required would make
  // every event this build writes fail.
  const source = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "lib", "agent", "codevalancheAgentWireTypes.ts"),
    "utf8",
  )
  // `\r?` on purpose: the working tree is CRLF, and a regex that assumes LF
  // passes nowhere and fails everywhere on this machine.
  assert.match(
    source,
    /\r?\n {2}line\?: string\r?\n/,
    "CodevalancheAgentEvidencePayload.line must stay optional: events written before 2026-09-12 carry it and events written after do not",
  )
})

test("the vendored old-build fixtures still declare the build they came from", () => {
  // A fixture that loses its provenance stops being evidence. Both files must
  // keep naming the commit and the shipped version, so a reader can check them
  // against `git show 8621dea8d:<path>` without trusting this suite.
  for (const fixture of ["projectionMessageParts.old.ts"]) {
    const source = readFileSync(path.join(FIXTURES, fixture), "utf8")
    assert.match(source, /8621dea8deb7a01cf551deb21e327cb73ea0d25f/, `${fixture} must name the commit it was copied from`)
    assert.match(source, /0\.2\.7187/, `${fixture} must name the shipped version it was copied from`)
    assert.match(source, /DO NOT EDIT to make a test pass/, `${fixture} must keep its do-not-edit notice`)
  }
})
