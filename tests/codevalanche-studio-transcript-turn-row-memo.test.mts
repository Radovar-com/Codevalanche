import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { projectCodevalancheStudioConversationReadModel } from "../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"
import {
  CODEVALANCHE_TRANSCRIPT_ROW_COMPARE_DEPTH,
  CODEVALANCHE_TRANSCRIPT_ROW_PANEL_FIELDS,
  isSameCodevalancheTranscriptTurnRow,
  isSameTranscriptRowValue,
} from "../app/studio/_components/transcript/transcriptTurnRowMemo.ts"

/**
 * #170: a transcript row renders again only when what it reads changed. The
 * mounted proof is tests/components/codevalanche-studio-long-transcript-stream-cost-mounted.test.mts;
 * these pin the comparison it rests on.
 */

const ROOT = path.join(import.meta.dirname, "..")

test("#170: the memo compares exactly the panel fields the row reads", () => {
  const row = readFileSync(path.join(ROOT, "app/studio/_components/codevalancheStudioChatTranscriptRow.tsx"), "utf8")
  const read = new Set([...row.matchAll(/\binput\.([A-Za-z]\w*)/gu)].map((match) => match[1]!))
  assert.deepEqual([...read].sort(), [...CODEVALANCHE_TRANSCRIPT_ROW_PANEL_FIELDS].sort(),
    "a field the row reads must be compared, and a field it no longer reads must not re-render it")
})

test("#170: equal for a render means the same value, or plain members that are, depth levels down", () => {
  assert.equal(isSameTranscriptRowValue([], [], 1), true, "the new `[]` a container passes on every render")
  assert.equal(isSameTranscriptRowValue({ id: "w", rootDir: "C:/w" }, { id: "w", rootDir: "C:/w" }, 1), true)
  assert.equal(isSameTranscriptRowValue({ id: "w" }, { id: "w", extra: undefined }, 1), false)
  assert.equal(isSameTranscriptRowValue({ list: [1] }, { list: [1] }, 1), false, "below the depth only identity holds")
  assert.equal(isSameTranscriptRowValue({ list: [1] }, { list: [1] }, 2), true)
  assert.equal(isSameTranscriptRowValue(new Map([["a", 1]]), new Map([["a", 1]]), 3), false, "a Map is never read member by member")
  assert.equal(isSameTranscriptRowValue(() => 1, () => 1, 3), false)
  assert.equal(isSameTranscriptRowValue("x".repeat(4), "xxxx", 0), true, "strings compare by value")
})

function serverEntry(id: string, kind: "user" | "agent", body: string, at: string) {
  return {
    id, kind, title: kind === "user" ? "You" : "Codevalanche", body, createdAt: at, relatedId: `run_${id}`,
    status: kind === "user" ? "neutral" : "success",
    changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [],
  } as const
}

test("#170: two projections of one conversation give settled turns that compare equal, and the streamed one that does not", () => {
  const entries = [
    serverEntry("message:u1", "user", "Hunt bugs", "2026-10-12T20:00:00.000Z"),
    serverEntry("message:a1", "agent", "x".repeat(3 * 1024 * 1024), "2026-10-12T20:00:01.000Z"),
  ]
  const user = { id: "u-live", role: "user" as const, title: "You", body: "Again", createdAt: "2026-10-13T00:00:00.000Z", modelId: "m", runId: "run_live" }
  const before = { id: "a-live", role: "assistant" as const, title: "Codevalanche", body: "Start", createdAt: "2026-10-13T00:00:01.000Z", modelId: "m", status: "responding" as const }
  const after = { ...before, body: "Start, and one more word" }
  const first = projectCodevalancheStudioConversationReadModel({ serverEntries: entries as never, localEntries: [user, before] })
  const second = projectCodevalancheStudioConversationReadModel({ serverEntries: entries as never, localEntries: [user, after] })
  assert.equal(first.turns.length, 4)
  const shared = {}
  const same = first.turns.map((turn, index) => isSameCodevalancheTranscriptTurnRow(
    { shared, turn, originLabel: undefined, forkDivider: undefined },
    { shared, turn: second.turns[index]!, originLabel: undefined, forkDivider: undefined },
  ))
  assert.notEqual(first.turns[1], second.turns[1], "the projection builds new turn objects on every render")
  assert.deepEqual(same, [true, true, true, false], "only the streamed answer renders again")
})

test("#170: a row renders again when its shared options, fork label or fork divider change", () => {
  const turn = { id: "t", body: "b", steerSegment: { index: 0, count: 2, runLive: true, open: false, answerBody: "b" } }
  const row = { shared: {}, turn, originLabel: "Executed with Claude Code", forkDivider: { sourceTitle: "Origin" } }
  assert.equal(isSameCodevalancheTranscriptTurnRow(row, {
    ...row, turn: { ...turn, steerSegment: { ...turn.steerSegment } }, forkDivider: { sourceTitle: "Origin" },
  }), true, "rebuilt, equal segment and divider")
  assert.equal(isSameCodevalancheTranscriptTurnRow(row, { ...row, shared: {} }), false)
  assert.equal(isSameCodevalancheTranscriptTurnRow(row, { ...row, originLabel: undefined }), false)
  assert.equal(isSameCodevalancheTranscriptTurnRow(row, { ...row, forkDivider: { sourceTitle: "Other" } }), false)
  assert.equal(isSameCodevalancheTranscriptTurnRow(row, { ...row, turn: { ...turn, steerSegment: { ...turn.steerSegment, open: true } } }), false)
  assert.equal(CODEVALANCHE_TRANSCRIPT_ROW_COMPARE_DEPTH, 3)
})
