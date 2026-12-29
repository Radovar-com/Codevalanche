// Consume the Rust export and its actual HTTP emissions, never Rust source.
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { render } from "./render-http-replies.mjs"

const [log, mode, ...more] = process.argv.slice(2)
assert.ok(log && mode === "--check" || log && mode === "--write")
assert.equal(more.length, 0)
const text = readFileSync(log === "--from-stdin" ? 0 : log, "utf8").replace(/^\uFEFF/u, "")
assert.match(text, /test result: ok\. [1-9]\d* passed; 0 failed;/u)
const select = marker => text.split(/\r?\n/u).filter(line => line.startsWith(marker + " ")).map(line => JSON.parse(line.slice(marker.length + 1)))
const types = select("CV_ARTIFACT_CONTRACT")
assert.equal(types.length, 1)
const target = "lib/generated/contracts/workspace-routes/artifact-replies.ts"
const output = render(types[0])
if (mode === "--write") writeFileSync(target, output)
assert.equal(readFileSync(target, "utf8").replaceAll("\r\n", "\n"), output)
const readers = await import(pathToFileURL(target))
const cases = {
  ArtifactList: 15, RecordedMedia: 13, ArtifactDocument: 12, PageSource: 4, ArtifactOpened: 1, ArtifactFailure: 2,
  PageAction: 3, PageCapture: 7, PageSaved: 4, FileHistory: 17, FileRestored: 2,
}
// A key that is sometimes omitted must still be written for a sample that supplies it.
function keys(value) {
  if (Array.isArray(value)) return value.map(keys)
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(k => [k, keys(value[k])]))
  return null
}
const samples = select("CV_ARTIFACT_SAMPLE")
assert.deepEqual(samples.map(s => s.name).sort(), Object.keys(cases).sort())
let mutations = 0
for (const { name, body, status, writes, changes } of samples) {
  assert.equal(writes, cases[name])
  assert.equal(status, name === "ArtifactFailure" ? 400 : 200)
  assert.deepEqual(readers[name].parse(body), body)
  let omittedOptionals = 0
  const pending = new Set(["0:3"])
  for (let i = 0; i < writes; i++) for (const mode of [0, 1, 2]) pending.add(i + ":" + mode)
  for (const [index, fault, code, changed] of changes) {
    assert.ok(pending.delete(index + ":" + fault), name)
    if (fault === 3) {
      assert.equal(code, 503)
      assert.deepEqual(changed, body)
    } else {
      assert.equal(code, status)
      assert.notDeepEqual(changed, body)
      if (readers[name].safeParse(changed).success) {
        assert.equal(fault, 1, name)
        assert.notDeepEqual(keys(changed), keys(body))
        omittedOptionals++
      }
    }
    mutations++
  }
  assert.equal(pending.size, 0)
  assert.equal(omittedOptionals, name === "ArtifactList" || name === "RecordedMedia" ? 4 : name === "ArtifactDocument" ? 1 : 0)
}
assert.equal(mutations, 251)

// Replay the exported HTTP samples through the screen readers, including the
// changed bytes and the mutated status from the native version writer.
const { readWorkspaceArtifactList, readWorkspaceArtifactDocument } =
  await import("../../lib/codevalanche/workspace/readWorkspaceArtifacts.ts")
const { readResultDetails, restoreResultVersion } =
  await import("../../app/studio/_components/codevalancheStudioResultVersions.ts")
const { readPageActionReceipt, readPageEditReceipt, isPageThemeReceipt } =
  await import("../../lib/generated/contracts/workspace-routes/page-edit-replies.ts")
const byName = name => samples.find(sample => sample.name === name)
const catalog = byName("ArtifactList").body
const file = byName("ArtifactDocument").body
const list = readWorkspaceArtifactList(catalog, "ws")
assert.equal(list?.incomplete, false)
assert.deepEqual(list.documents, catalog.documents)
assert.equal(readWorkspaceArtifactList(catalog, "other"), null)
const row = list.documents[0]
assert.deepEqual(readWorkspaceArtifactDocument(file, "ws", row.path), file.document)
assert.equal(readWorkspaceArtifactDocument(file, "ws", "other.html"), null)
assert.deepEqual(readPageActionReceipt(byName("PageAction").body, "ws", "p", 200), { pageId: "p" })
assert.deepEqual(readPageEditReceipt(byName("PageSaved").body, "ws", "p", 2), { version: 3 })
assert.equal(isPageThemeReceipt(byName("ArtifactOpened").body, 200), true)
const oldFetch = globalThis.fetch
try {
  const mock = (body, status) => { globalThis.fetch = async () => Response.json(body, { status }) }
  const history = byName("FileHistory"), receipt = byName("FileRestored")
  mock(history.body, history.status)
  const read = workspace => readResultDetails(workspace, { row, version: null })
  const current = await read("ws")
  assert.equal(current.current, "a".repeat(64))
  assert.deepEqual(current.versions, history.body.versions)
  assert.deepEqual(current.asked, history.body.asked)
  await assert.rejects(read("other"), { refusal: "failed" })
  const restore = () => restoreResultVersion("ws", row, "b".repeat(64), current.current, "synthetic")
  mock(receipt.body, receipt.status)
  await restore()
  for (const [, , status, body] of receipt.changes) {
    mock(body, status)
    await assert.rejects(restore(), { refusal: "failed" })
  }
  mock(byName("ArtifactFailure").body, 400)
  await assert.rejects(restore(), { refusal: "failed" })
} finally {
  globalThis.fetch = oldFetch
}
console.log(JSON.stringify({ cases: samples.length, mutations, restoreRejections: 7 }))
