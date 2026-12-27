import assert from "node:assert/strict"
import test from "node:test"
import { readPageDocument, readPublishedPages } from "../../app/studio/_components/codevalancheStudioPublishedPages.ts"
import { readBoardDetail, readBoards } from "../../app/studio/_components/studioBoard.ts"
import { readPageThreads, readThreadList } from "../../lib/desktop/codevalanchePageThreads.ts"
import { isThreadActionReceipt, readBoardSaveReceipt } from "../../lib/generated/contracts/workspace-routes/page-edit-replies.ts"

const detail = {
  ok: true, workspaceId: "w", pageId: "p", version: 2, source: "now",
  page: { pageId: "p", title: "Report", latestVersion: 2, versions: [{ version: 1 }, { version: 2 }] },
}
const draft = { pageId: "p", version: 2, requestId: "draft-001", source: "draft" }
const frame = { pageId: "p", version: 2, name: "Report", x: 0, y: 1, width: 640, height: 480, locked: false }
const board = { boardId: "b", title: "Board", version: 2, frames: [frame], notes: [] }
const receipt = { ok: true, workspaceId: "w", board }
const thread = {
  id: "th", pageId: "p", tag: "p", status: "open", resolvedBy: null, sent: null,
  anchor: { version: 2, selector: "p", htmlExcerpt: "Text" },
  comments: [{ id: "cm", text: "Text", author: "person", at: "2026-01-01T10:00:00Z" }],
}

test("page details keep the matching draft and only readable neighbours", () => {
  const page = { ...detail.page, versions: [null, { version: 1 }, { version: "2" }, { version: 2 }] }
  const doc = readPageDocument({ ...detail, page, draft }, "w", "p", null)
  assert.equal(doc?.source, "draft")
  assert.equal(doc?.recovered?.original, "now")
  assert.deepEqual(doc?.versions, detail.page.versions)
  assert.equal(readPageDocument({ ...detail, version: 1, draft }, "w", "p", 1)?.source, "now")
  assert.equal(readPageDocument({ ...detail, draft: { ...draft, pageId: "other" } }, "w", "p", null)?.source, "now")
  assert.deepEqual(readPublishedPages([{}, { pageId: "p", title: "Title", latestVersion: 1 }]), [
    { pageId: "p", title: "Title", latestVersion: 1 },
  ])
})

test("foreign page owner, wrong version and unreadable content cannot replace the page", () => {
  for (const change of [{ ok: false }, { source: 2 }, { version: 1 }, { workspaceId: "foreign" },
    { page: { ...detail.page, projectId: "foreign" } }, { page: { ...detail.page, versions: [null] } },
    { page: { ...detail.page, pageId: "other" } }]) {
    assert.equal(readPageDocument({ ...detail, ...change }, "w", "p", null), null)
  }
})

test("board reads preserve legacy notes and frames without optional metadata", () => {
  const item = { ...board, notes: [{ id: "n", kind: "note", x: 1, y: 2, text: "Text" }] }
  const data = { ...receipt, board: item, versions: [1, null, 2.5, 2] }
  assert.deepEqual(readBoardDetail(data, "w", "b", 200), { board: item, versions: [1, 2] })
  assert.deepEqual(readBoardDetail(receipt, "w", "b", 200), { board, versions: [] })
  assert.equal(readBoardDetail(data, "w", "other", 200), null)
  assert.equal(readBoardDetail(data, "other", "b", 200), null)
  assert.equal(readBoardDetail(data, "w", "b", 202), null)
  assert.deepEqual(readBoards([null, { ...board, frames: [{ ...frame, width: -1 }] }, item]), [item])
})

test("board confirmation checks status and revision before projecting the full row", () => {
  const save = (raw: unknown, status = 200) => readBoards([readBoardSaveReceipt(raw, "w", "b", 1, status)])[0]
  assert.deepEqual(save(receipt), board)
  assert.equal(save(receipt, 503), undefined)
  assert.equal(save({ ...receipt, board: { ...board, version: 3 } }), undefined)
  assert.equal(save({ ...receipt, board: { ...board, frames: [{ ...frame, locked: "false" }] } }), undefined)
  assert.equal(save({ ...receipt, board: { ...board, notes: [{ text: "Text", x: 0, y: 0 }] } }), undefined)
})

test("a failed or foreign thread refresh cannot clear the current page", () => {
  const list = { ok: true, pageId: "p", latestVersion: 2, threads: [null, thread] }
  assert.deepEqual(readThreadList(list, "p", 200), readPageThreads([thread], "p"))
  assert.equal(readThreadList(list, "another", 200), null)
  assert.equal(readThreadList({ ...list, threads: {} }, "p", 200), null)
  assert.equal(readThreadList(list, "p", 503), null)
  assert.deepEqual(readThreadList({ ok: true, threads: [] }, "p", 200), [])
})

test("thread actions require the right page and the requested effect", () => {
  const body = { ok: true, pageId: "p", threads: [thread] }
  const rows = readPageThreads(body.threads, "p")
  const create = { action: "create", threadId: "th", text: "Text" }
  assert.equal(rows.length, 1)
  assert.equal(isThreadActionReceipt(body, "p", create, rows, 200), true)
  assert.equal(isThreadActionReceipt(body, "p", { ...create, text: "other" }, rows, 200), false)
  assert.equal(isThreadActionReceipt(body, "p", create, rows, 202), false)
  assert.equal(isThreadActionReceipt(body, "other", create, rows, 200), false)
  assert.equal(isThreadActionReceipt({ ...body, latestVersion: 2 }, "p", create, rows, 200), false)
  assert.deepEqual(readPageThreads([{ ...thread, comments: [null] }, thread], "p"), rows)
})
