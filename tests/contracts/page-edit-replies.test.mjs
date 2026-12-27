import assert from "node:assert/strict"
import test from "node:test"
import { stripTypeScriptTypes } from "node:module"
import { readFileSync } from "node:fs"
import { pageFailureKey, pageResult } from "../../app/studio/_components/codevalancheStudioPageFailures.ts"
import {
  isPageThemeReceipt, isThreadActionReceipt, readBoardSaveReceipt, readPageActionReceipt, readPageDraftReceipt,
  readPageEditReceipt, readPageKeepReceipt, readPageRestoreReceipt,
} from "../../lib/generated/contracts/workspace-routes/page-edit-replies.ts"
import { pageEditOutput, renderPageEditReplies } from "../../scripts/contracts/generate-project-reads.mjs"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const base = { ok: true, workspaceId: "ws", pageId: "page", version: 6 }
const check = (body, version = 5) => readPageEditReceipt(body, "ws", "page", version)
const response = (body, status = 200) => ({ ok: status === 200, status, json: async () => body })

test("page edit receipts follow native route, append and replay", () => {
  const snapshot = renderPageEditReplies(read)
  assert.equal(snapshot, read(pageEditOutput))
  for (const [file, fragment] of [
    ["artifacts", 'Echo::Current(edit.page_id)'], ["artifacts", 'Echo::from_owner(&receipt["version"])'], ["pages_store", 'v.sha256 == sha256'],
    ["pages_person", "identity.replay(root,"], ["pages", "person::require_base(&page, base)"],
    ["pages_request", "prior.receipt.clone()"], ["pages_request", "prior.arguments_hash != self.args_hash"],
  ]) assert.throws(() => renderPageEditReplies(path => path.endsWith("/" + file + ".rs")
    ? read(path).replaceAll(fragment, "changed") : read(path)), /Project read contract/u, fragment)
  const changed = renderPageEditReplies(path => path.endsWith("/pages_store.rs")
    ? read(path).replace("latest_version.checked_add(1)", "latest_version.checked_add(2)") : read(path))
  assert.notEqual(changed, snapshot)
})

test("unchanged, appended and replayed versions remain usable", async () => {
  for (const version of [5, 6, 6, 5]) {
    const body = await pageResult(response({ ...base, version }), "editPageVersion")
    assert.deepEqual(check(body), { version })
  }
  assert.deepEqual(check({ ...base, version: Number.MAX_SAFE_INTEGER }, Number.MAX_SAFE_INTEGER), { version: Number.MAX_SAFE_INTEGER })
})

test("proposals and manual edits reject foreign or contradictory success replies", () => {
  for (const change of [{ ok: false }, { ok: "true" }, { error: "bad" }, { code: "bad" }, { pageIssue: "bad" },
    { errorCode: "failed" }, { errorInfo: {} }, { statusCode: 503 }, { status: "failed" },
    { workspaceId: "other" }, { pageId: "other" }, { workspaceId: undefined }, { pageId: undefined }]) {
    assert.equal(check({ ...base, ...change }), null)
  }
  for (const body of [null, [], 7, "ok", { version: 6 }]) assert.equal(check(body), null)
})

test("versions count single native appends and must remain exact numbers", () => {
  for (const version of [-1, 0, 4, 5.5, 7, "6", Infinity, NaN, 2 ** 53]) {
    assert.equal(check({ ...base, version }), null)
  }
  for (const version of [0, -1, 5.5, NaN, 2 ** 53]) assert.equal(check(base, version), null)
  assert.equal(check({ ...base, version: 2 ** 53 }, Number.MAX_SAFE_INTEGER), null)
})

test("HTTP failure and legacy conflict keep their original error handling", async () => {
  await assert.rejects(pageResult(response(base, 503), "editPageVersion"))
  await assert.rejects(pageResult({ ...response(base, 202), ok: true }, "editPageVersion"))
  await assert.rejects(pageResult(response(Object.assign([], { ok: true })), "editPageVersion"))
  for (const body of [{ ok: false }, { ok: false, code: "page_version_conflict" }]) {
    await assert.rejects(pageResult(response(body, 409), "editPageVersion"),
      error => pageFailureKey(error, "studio.artifacts.saveFailure") === "studio.artifacts.conflict")
  }
})

test("draft receipts track native dispatch, base check and version", () => {
  for (const [file, fragment] of [
    ["artifacts", 'if edit.action == "savePageDraft"'], ["artifacts", "pages::write_draft("],
    ["artifacts", 'edit.expected_workspace_id != workspace'], ["pages_person", "page.latest()?.version != base"],
    ["pages_draft", "require_base(&p, base)"], ["pages_draft", '"version":base'],
  ]) assert.throws(() => renderPageEditReplies(path => path.endsWith("/" + file + ".rs")
    ? read(path).replaceAll(fragment, "changed") : read(path)), /Project read contract/u, fragment)
})

test("draft write and removal confirm the exact base, including retries", () => {
  for (const version of [1, 6, 6, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(readPageDraftReceipt({ ...base, version }, "ws", "page", version, 200), { version })
  }
  for (const body of [null, [], { ok: true }, { ...base, pageId: "other" }, { ...base, workspaceId: "other" },
    { ...base, code: "page_draft_conflict" }, { ...base, error: "bad" }, { ...base, ok: false }]) {
    assert.equal(readPageDraftReceipt(body, "ws", "page", 6, 200), null)
  }
  for (const version of [0, 5, 7, "6", 6.5, 2 ** 53]) {
    assert.equal(readPageDraftReceipt({ ...base, version }, "ws", "page", 6, 200), null)
  }
  for (const status of [201, 202, 204, 409, 503]) assert.equal(readPageDraftReceipt(base, "ws", "page", 6, status), null)
})

test("draft conflict keeps its own diagnostic without reusing the bare edit conflict", async () => {
  const failure = body => pageResult(response(body, 409))
  const key = error => pageFailureKey(error, "studio.artifacts.saveFailure")
  await assert.rejects(failure({ ok: false, code: "page_draft_conflict" }), error => key(error) === "studio.artifacts.draftConflict")
  await assert.rejects(failure({ ok: false }), error => key(error) === "studio.artifacts.saveFailure")
})

test("page action receipts follow native delete and restore branches", () => {
  for (const [file, fragment] of [
    ["artifacts", 'Some("restorePageVersion")'], ["artifacts", 'body.get("baseVersion")'],
    ["artifacts", "page_id,version,request,base)"], ["artifacts", 'Some("deletePage")'],
    ["artifacts", "pages::delete_page(ctx,workspace,page_id)"], ["artifacts", 'page_id: page_id.into()}),'],
    ["pages_person", "Some(base) => Source::Edit"], ["pages_person", "&publication, source)"],
  ]) assert.throws(() => renderPageEditReplies(path => path.endsWith("/" + file + ".rs")
    ? read(path).replaceAll(fragment, "changed") : read(path)), /Project read contract/u, fragment)
})

test("restore accepts unchanged, appended and replayed versions relative to the latest", () => {
  for (const version of [5, 6, 6]) assert.deepEqual(readPageRestoreReceipt({ ...base, version }, "ws", "page", 5, 200), { version })
  for (const version of [1, 4, 5.5, 7, "6", undefined]) {
    assert.equal(readPageRestoreReceipt({ ...base, version }, "ws", "page", 5, 200), null)
  }
  assert.equal(readPageRestoreReceipt(base, "ws", "page", 5, 202), null)
})

test("delete and open actions need an unversioned page receipt for their own workspace", () => {
  const identity = { ok: true, workspaceId: "ws", pageId: "page" }
  assert.deepEqual(readPageActionReceipt(identity, "ws", "page", 200), { pageId: "page" })
  for (const change of [{ ok: false }, { workspaceId: "other" }, { pageId: "other" }, { error: "bad" }, { version: 1 }]) {
    assert.equal(readPageActionReceipt({ ...identity, ...change }, "ws", "page", 200), null)
  }
  assert.equal(readPageActionReceipt(identity, "ws", "page", 202), null)
  assert.equal(readPageActionReceipt({ ok: true }, "ws", "page", 200), null)
})

test("page creation and theme receipts follow their native branches", async () => {
  for (const [file, fragment] of [
    ["artifacts", 'Some("keepAsPage")'], ["artifacts", "pages::keep_file_as_page_from("],
    ["artifacts", 'Echo::from_owner(&receipt["page_id"])'], ["artifacts", 'Some("setPageCheckThemes")'],
    ["artifacts", 'page_checker::set_themes(workspace,themes)'], ["artifacts", 'return write_reply(replies::ArtifactOpened { ok: Flag });'],
    ["pages_person", "path, page: None, summary: None"], ["pages", "page_id: Uuid::new_v4()"],
    ["pages", "latest_version: 0"], ["pages", "page.append_version("],
  ]) assert.throws(() => renderPageEditReplies(path => path.endsWith("/" + file + ".rs")
    ? read(path).replaceAll(fragment, "changed") : read(path)), /Project read contract/u, fragment)
  const changed = renderPageEditReplies(path => path.endsWith("/pages_store.rs")
    ? read(path).replace("latest_version.checked_add(1)", "latest_version.checked_add(2)") : read(path))
  const source = stripTypeScriptTypes(changed).replace(/"(\.\/(?:artifact|page-owner)-replies\.ts)"/gu,
    (_, file) => JSON.stringify(new URL(file, new URL("../../" + pageEditOutput, import.meta.url)).href))
  const changedReader = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))
  const pageId = "00000000-0000-4000-8000-000000000001"
  const keep = version => changedReader.readPageKeepReceipt({ ...base, pageId, version }, "ws", 200)
  assert.equal(keep(1), null)
  assert.deepEqual(keep(2), { pageId })
})

test("keep receipts identify the new page and preserve its original version on replay", () => {
  const pageId = "00000000-0000-4000-8000-000000000001"
  const kept = { ...base, pageId, version: 1 }
  for (const reply of [kept, { ...kept }]) assert.deepEqual(readPageKeepReceipt(reply, "ws", 200), { pageId })
  for (const change of [{ ok: false }, { code: "bad" }, { pageId: "" }, { pageId: "page" }, { pageId: 1 },
    { pageId: pageId.replace("-4", "-5") }, { pageId: pageId.replace("-8", "-0") },
    { workspaceId: "other" }, { version: 2 }, { version: "1" }, { version: undefined }]) {
    assert.equal(readPageKeepReceipt({ ...kept, ...change }, "ws", 200), null)
  }
  assert.equal(readPageKeepReceipt(kept, "ws", 202), null)
})

test("only the native empty acknowledgement confirms a theme update", () => {
  assert.equal(isPageThemeReceipt({ ok: true }, 200), true)
  for (const body of [null, [], { ok: false }, { ok: "true" }, {}, { ok: true, error: "bad" }, base]) {
    assert.equal(isPageThemeReceipt(body, 200), false)
  }
  for (const status of [202, 204, 409, 500]) assert.equal(isPageThemeReceipt({ ok: true }, status), false)
})

test("board saves and thread replies track native versions, replay and mutations", () => {
  for (const [file, fragment] of [
    ["artifacts", "pages::save_board("], ["artifacts", "pages::page_thread_action("],
    ["pages_boards", "return answer(&prior)"], ["pages_boards", "history.base(board.version)"],
    ["pages_boards", "board.version = base"], ["pages_boards", "prior.digest != request.digest"],
    ["pages_boards", "prior.board.clone()"], ["pages_boards", "let next = index::commit("],
    ["pages_threads", "threads: rows,"], ["pages_threads", "threads: load(&root, page)?,"],
    ["pages_catalog", "version: number, source, page,"], ["pages_boards", "board, versions,"],
    ["pages_boards", "board: board.project(&writer.root, project)?,"], ["pages_threads", "thread.sent.is_none()"],
    ["pages_threads", "existing.comments[0].text"], ["pages_threads", "c.id == comment_id"],
    ["pages_threads", "rows.retain(|t| t.id != thread_id)"], ["pages_threads", "thread.status = if resolve"],
  ]) assert.throws(() => renderPageEditReplies(path => path.endsWith("/" + file + ".rs")
    ? read(path).replaceAll(fragment, "changed") : read(path)), /Project read contract/u, fragment)
  const changed = renderPageEditReplies(path => path.endsWith("/pages_boards_store.rs")
    ? read(path).replace("board.version.checked_add(1)", "board.version.checked_add(2)") : read(path))
  assert.match(changed, /board\.version !== base \+ 2/u)
})

test("board receipt identifies exactly one new revision for create, save, restore and replay", () => {
  const board = { boardId: "b1", version: 3 }
  const created = { boardId: "00000000-0000-0000-0000-000000000001", version: 1 }
  const readBoard = (value, boardId = "b1", version = 2) =>
    readBoardSaveReceipt({ ok: true, workspaceId: "ws", board: value }, "ws", boardId, version, 200)
  assert.equal(readBoard(created, "", 0), created)
  assert.equal(readBoard(board), board)
  assert.equal(readBoard({ ...board, boardId: "other" }), null)
  for (const version of [2, 4, "3", undefined]) assert.equal(readBoard({ ...board, version }), null)
  assert.equal(readBoard({ ...board, version: 2 ** 53 }, "b1", Number.MAX_SAFE_INTEGER), null)
})

test("comment receipts honor the requested action, including already present replies", () => {
  const row = { id: "t", status: "open", sent: null, comments: [{ id: "a", text: "test", author: "person" }] }
  const check = (request, rows = [row], body = { ok: true, pageId: "page", threads: rows }) =>
    isThreadActionReceipt(body, "page", { threadId: "t", ...request }, rows, 200)
  assert.ok(check({ action: "create", commentId: "different", text: "test" }))
  assert.ok(check({ action: "reply", commentId: "a", text: "test" }))
  assert.ok(!check({ action: "reply", commentId: "other", text: "test" }))
  assert.ok(check({ action: "resolve" }, [{ ...row, status: "resolved" }]))
  assert.ok(!check({ action: "resolve" }))
  assert.ok(check({ action: "reopen" }))
  assert.ok(check({ action: "delete" }, []))
  assert.ok(!check({ action: "delete" }, [], { ok: true, pageId: "page", threads: [null] }))
  assert.ok(!check({ action: "markSent", threadIds: ["t"] }))
  assert.ok(check({ action: "markSent", threadIds: ["t"] }, [{ ...row, sent: { turnId: "prior" } }]))
})
