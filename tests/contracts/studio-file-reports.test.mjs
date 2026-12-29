import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { readStudioFileReports as read } from "../../lib/codevalanche/workspace/schemas/studioFileReports.ts"

const date = "2024-01-02T03:04:05.000Z"
const intakeReport = {
  workspaceId: "ws", workspaceName: "Project", templateId: "general_code_project", sourceOfTruth: "tier2_code",
  intakeRole: "creation_brief", generatedAt: date,
  brief: { value: "Sample", suppliedByUser: true, storedInManifest: true, documentPath: "docs/brief.md", extra: 1 },
  generationPlan: { objective: "", templateDirection: "", primaryRouteTargets: ["app/page.tsx"],
    expectedContractTargets: [], acceptanceCriteria: ["check"], recommendedNextPrompts: [] },
  currentProjectShape: { fileCount: 2, routeCount: 1, componentCount: 1, contractCount: 0,
    routeFiles: ["app/page.tsx"], contractFiles: [] },
  guardrails: [],
}
const diff = { path: "a.txt", status: "modified", beforeLineCount: 1, afterLineCount: 2, lineDelta: 1,
  previewLines: [{ type: "add", value: "a" }], diagnostic: "retained" }
const latestReviewCompare = {
  workspaceId: "ws", createdAt: date, base: { type: "snapshot", snapshotId: "s", label: "Snapshot" },
  target: { type: "current", snapshotId: null, label: "Current" },
  summary: { addedFileCount: 0, removedFileCount: 0, modifiedFileCount: 1, unchangedFileCount: 10, changedFileCount: 1 },
  files: [diff],
}

test("native and previous file responses agree on report limits and omission", async () => {
  const source = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8")
  const native = file => source("desktop/native/rust/codevalanche-projects/src/" + file + ".rs")
  const studio = native("studio")
  for (const fragment of ['details["intakeReport"] = intake', 'details["latestReviewCompare"] = compare',
    '"sourceOfTruth":"tier2_code"', '"intakeRole":"creation_brief"', "routes.iter().take(8)", "contracts.iter().take(8)"]) {
    assert.ok(studio.includes(fragment), fragment)
  }
  const { renderTreeLimits } = await import("../../scripts/contracts/generate-project-reads.mjs")
  const expected = renderTreeLimits(source)
  for (const selector of ["routes", "contracts"]) {
    const term = selector + ".iter().take(8)"
    assert.notEqual(renderTreeLimits(file => source(file).replace(term, selector + ".iter().take(9)")), expected)
  }
  const compare = native("compare")
  for (const fragment of ["latest_with_index_reader", "return Ok(Value::Null)", "hunks.len() >= 64", "let mut remaining = 1024",
    "files.push(wire::object(d)?)", "Compared::Report(wire::DiffReport {", "summary, files, created: ctx.timestamp()?",
    "Self::Report(report) => report.encode()", "match skipped.into_rows()", "skipped_files, skipped_count,",
    '"lineDelta":new as i64-old as i64']) assert.ok(compare.includes(fragment), fragment)
  const wire = native("compare/replies").split("record!(DiffReport {")[1]?.split("});")[0]
  for (const fragment of ['files: Vec<Object> => "files"', 'skipped_files: Vec<Skipped> => "skippedFiles"',
    'skipped_count: usize => "skippedFileCount"']) assert.ok(wire?.includes(fragment), fragment)
  const gaps = native("search_inventory")
  for (const fragment of ["if let Some((rows, count)) = self.into_rows()", 'answer["skippedFileCount"] = json!(count)',
    "self.unread.truncate(Self::MAX_ROWS)", "Some((self.unread, self.count))"]) assert.ok(gaps.includes(fragment), fragment)
  assert.ok(compare.includes('if s != Some("unchanged") {'), "unchanged files are counted and left out")
})

test("missing and null reports remain compatible with older views", () => {
  const empty = { intakeReport: null, latestReviewCompare: null }
  assert.deepEqual(read({}), empty)
  assert.deepEqual(read(empty), empty)
  assert.deepEqual(read({ intakeReport }), { ...empty, intakeReport })
  assert.deepEqual(read({ latestReviewCompare }), { ...empty, latestReviewCompare })
  assert.equal(read(null), null)
})

test("reports keep original diagnostics and identities", () => {
  const data = read({ intakeReport, latestReviewCompare })
  assert.equal(data.intakeReport, intakeReport)
  assert.equal(data.latestReviewCompare, latestReviewCompare)
  assert.equal(read({ intakeReport, latestReviewCompare: { ...latestReviewCompare, workspaceId: "different" } }), null)
})

test("brief fields, path projections and counts are checked before use", () => {
  const generationPlan = intakeReport.generationPlan
  const currentProjectShape = intakeReport.currentProjectShape
  for (const bad of [{ brief: null }, { brief: { ...intakeReport.brief, value: true } },
    { brief: { ...intakeReport.brief, suppliedByUser: "true" } }, { guardrails: [null] },
    { generationPlan: { ...generationPlan, expectedContractTargets: ["x"] } },
    { currentProjectShape: { ...currentProjectShape, componentCount: -1 } },
    { currentProjectShape: { ...currentProjectShape, routeCount: 2 } }]) {
    assert.equal(read({ intakeReport: { ...intakeReport, ...bad } }), null)
  }
  const routes = Array.from({ length: 10 }, (_, i) => "app/" + i + "/page.tsx")
  const large = {
    ...intakeReport, currentProjectShape: { ...currentProjectShape, fileCount: 12, routeCount: 10, routeFiles: routes },
    generationPlan: { ...generationPlan, primaryRouteTargets: routes.slice(0, 8) },
  }
  assert.ok(read({ intakeReport: large }))
  assert.equal(read({ intakeReport: { ...large, generationPlan: { ...large.generationPlan, primaryRouteTargets: routes } } }), null)
})

test("unchanged files may be omitted and skipped rows may be abbreviated", () => {
  const review = { ...latestReviewCompare, skippedFileCount: 302, skippedFiles: [{ path: "b.txt", reason: "unreadable" }] }
  assert.ok(read({ latestReviewCompare: review }))
  assert.equal(read({ latestReviewCompare: { ...review, skippedFileCount: 0 } }), null)
  assert.ok(read({ latestReviewCompare: { ...review, files: [{ ...diff, lineCountsUnavailable: true }] } }))
})

test("invalid diff entries, counts and snapshot references cannot certify a review", () => {
  for (const change of [{ files: [null] }, { files: [diff, diff] }, { files: [] }, { files: [{ ...diff, lineDelta: 0 }] },
    { files: [{ ...diff, hunks: [null] }] }, { files: [{ ...diff, previewLines: [{ type: "bad", value: "" }] }] },
    { files: [{ ...diff, beforeSha256: "wrong" }] }, { summary: { ...latestReviewCompare.summary, changedFileCount: 0 } },
    { base: { ...latestReviewCompare.base, snapshotId: null } }, { target: { ...latestReviewCompare.target, type: "snapshot" } }]) {
    assert.equal(read({ latestReviewCompare: { ...latestReviewCompare, ...change } }), null)
  }
})
