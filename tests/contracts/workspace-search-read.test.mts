import assert from "node:assert/strict"
import test from "node:test"
import { workspaceSearchFoldPairs } from "../../lib/generated/contracts/workspace-routes/search-fold.ts"
import {
  CodevalancheWorkspaceSearchRequestSchema as request,
  readWorkspaceSearchReport,
  readWorkspaceReplacement,
} from "../../lib/codevalanche/workspace/workspaceSearchReplaceContract.ts"

const input = { query: "🌏", caseSensitive: true, wholeWord: false, includePatterns: ["./src\\*.txt", "src/*.txt"], excludePatterns: [] }
const path = "src/a.txt"
const match = {
  matchId: path + ":1", lineNumber: 1, columnNumber: 2, startOffset: 1, endOffset: 3,
  byteStart: 2, byteEnd: 6, matchText: "🌏", linePreview: "é🌏", previewMatchStart: 1, previewMatchEnd: 3,
}
const file = { path, contentSha256: "a".repeat(64), sizeBytes: 6, matchCount: 1, matches: [match], truncated: false }
const report = {
  ...input, workspaceId: "w", includePatterns: ["src/*.txt"], files: [file], fileCount: 1, matchCount: 1,
  scannedFileCount: 1, truncated: false, truncationReason: null, skippedFiles: [{ path: "src/b.txt", reason: "future" }],
  generatedAt: "2000-01-01T00:00:00Z",
}
const read = (changes = {}, envelope = {}) =>
  readWorkspaceSearchReport({ ok: true, workspaceId: "w", report: { ...report, ...changes }, ...envelope }, "w", input)

test("search writer keeps nullable reasons distinct from absent and invalid members", () => {
  for (const reason of ["match_cap", "file_match_cap"]) {
    assert.equal(read({ truncated: true, truncationReason: reason })?.truncationReason, reason)
  }
  for (const reason of [undefined, false, 1, "future"]) {
    assert.equal(read({ truncated: true, truncationReason: reason }), null)
  }
  assert.equal(read({ truncationReason: undefined }), null)
  assert.equal(read({ files: [{ ...file, matches: [{ ...match, byteStart: "2" }] }] }), null)
  assert.equal(read({ files: [{ ...file, matches: [{ ...match, startOffset: match.byteStart }] }] }), null)
  assert.equal(read({ skippedFiles: [{ path: "b", reason: "" }] }), null)
  assert.deepEqual(read({ extra: 1 }, { workspaceId: undefined }), { ...report, extra: 1 })
})

test("an Apply error still carries the reviewed receipt, never an Undo result", () => {
  const digest = "b".repeat(64)
  const preimageSha256 = file.contentSha256
  const body = {
    action: "apply" as const, query: input.query, replacement: "", expectedPlanSha256: digest,
    selections: [{ path, preimageSha256, startOffset: 1, endOffset: 3, byteStart: 2, byteEnd: 6, matchText: input.query }],
    dirtyPaths: [],
  }
  const plan = {
    workspaceId: "w", query: body.query, replacement: body.replacement, planSha256: digest,
    files: [{ path, preimageSha256, postimageSha256: "c".repeat(64), matchCount: 1,
      previousSizeBytes: 6, nextSizeBytes: 2, byteDelta: -4, hunks: [], hunksTruncated: false }],
    refusals: [], fileCount: 1, matchCount: 1, selectedCount: 1, totalByteDelta: -4, generatedAt: report.generatedAt,
  }
  const result = { ok: true, runId: "r", undoSnapshotId: "s", plan, changedPaths: [path] }
  const failed = readWorkspaceReplacement({
    ok: false, code: "verification_failed", error: "failed", result,
  }, false, "w", body)
  assert.equal(failed?.action, "failed")
  if (failed?.action === "failed" && "applied" in failed) assert.deepEqual(failed.applied, result)
  else assert.fail("missing receipt after write")
  assert.equal(readWorkspaceReplacement({ ok: true, result: { ...result, runId: "" } }, true, "w", body), null)
  assert.equal(readWorkspaceReplacement({ ok: true, result: {
    ok: true, undoSnapshotId: "s", restoredPaths: [path],
  } }, true, "w", body), null)
})

test("query counts UTF-16 units, patterns count scalars after normalization", () => {
  const full = { query: "🌏".repeat(200), includePatterns: ["🌏".repeat(240)], excludePatterns: Array.from({ length: 20 }, (_, i) => String(i)) }
  const parsed = request.parse(full)
  assert.deepEqual([parsed.maxMatches, parsed.maxMatchesPerFile], [500, 50])
  for (const change of [
    { query: full.query + "x" }, { includePatterns: ["🌏".repeat(241)] }, { excludePatterns: [...full.excludePatterns, "more"] },
    { maxMatches: 501 }, { maxMatchesPerFile: 51 },
  ]) assert.equal(request.safeParse({ ...full, ...change }).success, false)
})

test("known report data and unfamiliar skip reasons survive, including a legacy missing outer echo", () => {
  assert.deepEqual(read(), report)
  assert.deepEqual(read({}, { workspaceId: undefined }), report)
  assert.equal(read({ files: [], matchCount: 0, fileCount: 0 })?.matchCount, 0)
})

test("a refusal or inconsistent identity, query, options or filters cannot populate the selection", () => {
  for (const value of [{ ok: false }, { workspaceId: "x" }, { workspaceId: 1 }, { report: [] }]) assert.equal(read({}, value), null)
  for (const value of [
    { workspaceId: "x" }, { query: "different" }, { caseSensitive: false }, { wholeWord: true },
    { includePatterns: [] }, { excludePatterns: ["a"] }, { skippedFiles: [null] },
  ]) assert.equal(read(value), null)
})

test("UTF-8 bytes and UTF-16 positions are different and a broken match cannot be silently removed", () => {
  for (const change of [
    { byteEnd: 4 }, { endOffset: 5 }, { linePreview: null }, { previewMatchEnd: 4 }, { lineNumber: 0 },
    { matchId: "wrong" }, { matchText: "🌜" },
  ]) assert.equal(read({ files: [{ ...file, matches: [{ ...match, ...change }] }] }), null)
  assert.equal(read({ files: [{ ...file, matches: [match, match], matchCount: 2 }], matchCount: 2 }), null)
})

test("counts, paths and truncation metadata must agree", () => {
  for (const change of [
    { fileCount: 2 }, { matchCount: 2 }, { scannedFileCount: 0 }, { truncated: true }, { truncationReason: "match_cap" },
    { files: [{ ...file, contentSha256: "a" }] }, { files: [{ ...file, truncated: true }] },
    { files: [file, file], matchCount: 2, fileCount: 2, scannedFileCount: 2 },
  ]) assert.equal(read(change), null)
})

test("a folded Unicode match can have a different UTF-8 width from its query", () => {
  const folded = { ...input, query: "k", caseSensitive: false }
  const hit = { ...match, matchText: "K", linePreview: "éK", byteEnd: 5, endOffset: 2, previewMatchEnd: 2 }
  const current = { ...report, query: "k", caseSensitive: false, files: [{ ...file, sizeBytes: 5, matches: [hit] }] }
  assert.deepEqual(readWorkspaceSearchReport({ ok: true, report: current }, "w", folded), current)
})

test("the selected byte range must fit the file and text must be valid Unicode", () => {
  assert.equal(read({ files: [{ ...file, sizeBytes: 5 }] }), null)
  for (const broken of ["\ud800", "\udfff"]) {
    assert.equal(request.safeParse({ query: broken }).success, false)
    assert.equal(request.safeParse({ query: "x", includePatterns: [broken] }).success, false)
    const malformed = { ...match, matchText: broken, byteEnd: 5, endOffset: 2 }
    const current = { ...report, caseSensitive: false, files: [{ ...file, matches: [malformed] }] }
    assert.equal(readWorkspaceSearchReport({ ok: true, report: current }, "w", { ...input, caseSensitive: false }), null)
  }
})

test("lossy native UTF-8 decoding may expand a byte before or inside a hit", () => {
  for (const [query, startOffset, byteStart, byteEnd] of [["a", 1, 3, 4], ["\ufffd", 0, 0, 3]] as const) {
    const hit = { ...match, matchText: query, startOffset, endOffset: startOffset + 1, byteStart, byteEnd,
      matchId: path + ":" + startOffset, columnNumber: startOffset + 1, linePreview: "\ufffda",
      previewMatchStart: startOffset, previewMatchEnd: startOffset + 1 }
    const current = { ...report, query, files: [{ ...file, sizeBytes: 2, matches: [hit] }] }
    assert.deepEqual(readWorkspaceSearchReport({ ok: true, report: current }, "w", { ...input, query }), current)
  }
})

test("search rejects contradictory replies and verifies native folding before selecting a hit", () => {
  assert.equal(read({}, { error: "search_failed" }), null)
  const check = (query: string, matchText: string) => {
    const criteria = { ...input, query, caseSensitive: false }
    const size = new TextEncoder().encode(matchText).length
    const hit = { ...match, matchText, endOffset: 1 + matchText.length, byteEnd: 2 + size,
      linePreview: "é" + matchText, previewMatchEnd: 1 + matchText.length }
    const current = { ...report, query, caseSensitive: false, files: [{ ...file, sizeBytes: 2 + size, matches: [hit] }] }
    return readWorkspaceSearchReport({ ok: true, report: current }, "w", criteria)
  }
  for (const [query, hit] of [["cat", "CAT"], ["k", "K"], ["ΟΣ", "οσ"], ["𐐀", "𐐀"]] as const) {
    assert.ok(check(query, hit))
  }
  for (let i = 0; i < workspaceSearchFoldPairs.length; i += 2) {
    assert.ok(check(workspaceSearchFoldPairs.charAt(i), workspaceSearchFoldPairs.charAt(i + 1)))
  }
  for (const [query, hit] of [["cat", "dog"], ["İ", "i"], ["ΟΣ", "ος"], ["𐐀", "𐐨"]] as const) {
    assert.equal(check(query, hit), null)
  }
})
