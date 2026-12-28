import { readWorkspaceSearchReport } from "../../lib/codevalanche/workspace/workspaceSearchReplaceContract.ts"

export const literalTest = "search::export_studio_literal_matches"
const marker = "CV_STUDIO_LITERAL_MATCHES "
const seed = 0x41c7b93d, fixed = 12, generated = 160

function need(condition, reason) {
  if (!condition) throw new Error("Workspace search parity: " + reason)
}

// Build a proposed hit from the original text, independently of Rust's answer.
// The delimiters forbid a partial hit or another occurrence in the prefix.
function studioSpans(prefix, matchText, query, caseSensitive) {
  const input = { query, caseSensitive, wholeWord: false, includePatterns: [], excludePatterns: [] }
  const path = "fixture.txt", linePreview = prefix + matchText
  const startOffset = prefix.length, endOffset = linePreview.length
  const byteStart = Buffer.byteLength(prefix), byteEnd = Buffer.byteLength(linePreview)
  const hit = { matchId: path + ":" + startOffset, lineNumber: 1, columnNumber: startOffset + 1,
    startOffset, endOffset, byteStart, byteEnd, matchText, linePreview,
    previewMatchStart: startOffset, previewMatchEnd: endOffset }
  const file = { path, contentSha256: "a".repeat(64), sizeBytes: byteEnd, matchCount: 1, matches: [hit], truncated: false }
  const report = { ...input, workspaceId: "w", files: [file], fileCount: 1, matchCount: 1, scannedFileCount: 1,
    truncated: false, truncationReason: null, skippedFiles: [], generatedAt: "2000-01-01T00:00:00Z" }
  const received = readWorkspaceSearchReport({ ok: true, report }, "w", input)
  return received ? received.files[0].matches.map(row =>
    [row.byteStart, row.byteEnd, row.startOffset, row.endOffset, row.matchText]) : []
}

export function verifyLiteralMatches(output) {
  const lines = output.split(/\r?\n/u).map(line => line.trimEnd()).filter(Boolean)
  const at = lines.findIndex(line => line.startsWith(marker))
  need(lines.filter(line => line.startsWith(marker)).length === 1 &&
    lines[at - 2] === "running 1 test" && lines[at - 1] === "test " + literalTest + " ..." &&
    lines[at + 1] === "ok" && /^test result: ok\. 1 passed; 0 failed; 0 ignored; 0 measured; \d+ filtered out; finished in \d+(?:\.\d+)?s$/u.test(lines[at + 2]) &&
    lines.filter(line => /^(?:running \d+ tests?|test )/u.test(line)).length === 3, "unconfirmed native test")
  const wire = lines[at].slice(marker.length)
  const record = JSON.parse(wire)
  need(Array.isArray(record) && record.length === 3 && record[0] === seed && record[1] === fixed &&
    Array.isArray(record[2]) && record[2].length === fixed + generated, "incomplete corpus")
  const seen = new Set()
  const accepted = [0, 0]
  const expected = record[2].map((row, i) => {
    const id = "row " + i
    need(Array.isArray(row) && row.length === 5, id)
    const [prefix, hit, query, exact, spans] = row
    need(typeof prefix === "string" && !/[«»\r\n]/u.test(prefix) &&
      [hit, query].every(value => typeof value === "string" && /^«[^«»\r\n]+»$/u.test(value)) &&
      typeof exact === "boolean" && (i < fixed || prefix.startsWith((i - fixed) + ":")), id)
    const input = [prefix, hit, query, exact]
    const key = JSON.stringify(input)
    need(!seen.has(key), "duplicate " + id)
    seen.add(key)
    const answer = studioSpans(prefix, hit, query, exact)
    need(JSON.stringify(spans) === JSON.stringify(answer), "mismatch at " + id)
    if (answer.length) accepted[Number(i >= fixed)]++
    return [...input, answer]
  })
  need(accepted[0] > 0 && accepted[0] < fixed && accepted[1] > 0 && accepted[1] < generated, "missing verdict")
  need(Buffer.from(wire).equals(Buffer.from(JSON.stringify([seed, fixed, expected]))), "noncanonical UTF-8 bytes")
  return { seed, fixed, generated, compared: expected.length }
}
