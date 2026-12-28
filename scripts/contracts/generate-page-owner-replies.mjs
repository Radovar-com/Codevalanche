// Read the projection emitted by the project owners and exercise the real consumers.
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { render } from "./render-http-replies.mjs"

const [log, mode, ...extra] = process.argv.slice(2)
assert.ok(log && ["--write", "--check"].includes(mode) && extra.length === 0)
const text = readFileSync(log === "--from-stdin" ? 0 : log, "utf8").replace(/^\uFEFF/u, "")
assert.match(text, /test result: ok\. [1-9]\d* passed; 0 failed;/u)
const prefix = "CV_PAGE_OWNER "
const samples = text.split(/\r?\n/u).filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)))
const types = Object.create(null)
function index(spec) {
  if (typeof spec === "string") return spec
  if (Array.isArray(spec)) {
    assert.equal(spec.length, 2)
    return [spec[0], index(spec[1])]
  }
  const { model, fields } = spec
  assert.match(model, /^[A-Z]\w+$/u)
  const shape = Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, index(value)]))
  if (Object.hasOwn(types, model)) assert.deepEqual(types[model], shape)
  types[model] = shape
  return model
}
const counts = { PageDetail: 25, BoardDetail: 30, BoardSaved: 29, ThreadList: 39, ThreadAction: 38 }
assert.deepEqual(samples.map(s => index(s.schema)).sort(), Object.keys(counts).sort())
assert.equal(Object.keys(types).length, 17)
const file = "lib/generated/contracts/workspace-routes/page-owner-replies.ts"
const output = render(types, "export_page_owner_replies")
if (mode === "--write") writeFileSync(file, output)
assert.equal(readFileSync(file, "utf8").replaceAll("\r\n", "\n"), output)
const readers = await import(pathToFileURL(file))
let mutations = 0
for (const { schema: { model }, body, writes, changes } of samples) {
  assert.equal(writes, counts[model])
  assert.deepEqual(readers[model].parse(body), body)
  const remaining = new Set()
  for (let i = 0; i < writes; i++) for (const kind of [0, 1, 2]) remaining.add(i + ":" + kind)
  let skipped = 0, carried = 0
  for (const [i, kind, changed] of changes) {
    assert.ok(remaining.delete(i + ":" + kind))
    assert.notDeepEqual(body, changed)
    if (readers[model].safeParse(changed).success) {
      // Only absence of optional metadata and a substitution inside the page's
      // three serde_json::Value slots can still satisfy the structural contract.
      if (kind === 1) skipped++
      else {
        assert.equal(kind, 2)
        assert.equal(model, "PageDetail")
        const p = changed.page
        assert.ok([p.source, p.versions[0].by, p.versions[0].checks].some(v => v?._wrong === true))
        carried++
      }
    }
    mutations++
  }
  assert.equal(remaining.size, 0)
  assert.equal(skipped, model.startsWith("Board") ? 3 : model.startsWith("Thread") ? 2 : 1)
  assert.equal(carried, model === "PageDetail" ? 3 : 0)
}
assert.equal(mutations, 483)

const { readPageDocument } = await import("../../app/studio/_components/codevalancheStudioPublishedPages.ts")
const { readBoardDetail, readBoards } = await import("../../app/studio/_components/studioBoard.ts")
const { readThreadList, readPageThreads } = await import("../../lib/desktop/codevalanchePageThreads.ts")
const { readBoardSaveReceipt, isThreadActionReceipt } = await import("../../lib/generated/contracts/workspace-routes/page-edit-replies.ts")
const sample = name => samples.find(s => s.schema.model === name).body
const page = sample("PageDetail"), board = sample("BoardDetail"), saved = sample("BoardSaved")
const threads = sample("ThreadList"), action = sample("ThreadAction")
assert.equal(readPageDocument(page, "ws", page.pageId, null)?.source, "<p>A</p>")
assert.equal(readPageDocument(page, "other", page.pageId, null), null)
assert.deepEqual(readBoardDetail(board, "ws", "board", 200), { board: board.board, versions: [1, 2] })
assert.equal(readBoardDetail(board, "ws", "other", 200), null)
assert.equal(readBoardDetail(board, "ws", "board", 503), null)
const accepted = readBoardSaveReceipt(saved, "ws", "board", 1, 200)
assert.deepEqual(readBoards([accepted]), [saved.board])
assert.equal(readBoardSaveReceipt(saved, "ws", "board", 1, 503), null)
const rows = readPageThreads(action.threads, page.pageId)
assert.equal(rows.length, 1)
assert.deepEqual(readThreadList(threads, page.pageId, 200), rows)
assert.equal(readThreadList(threads, "other", 200), null)
assert.equal(readThreadList(threads, page.pageId, 503), null)
const request = { action: "resolve", threadId: "th" }
assert.equal(isThreadActionReceipt(action, page.pageId, request, rows, 200), true)
assert.equal(isThreadActionReceipt(action, page.pageId, request, rows, 503), false)
console.log(JSON.stringify({ cases: samples.length, mutations }))
