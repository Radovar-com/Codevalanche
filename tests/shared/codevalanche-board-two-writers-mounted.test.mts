import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { mergeBoard } from "../../app/studio/_components/studioBoardMerge.ts"
import type { StudioBoard } from "../../app/studio/_components/studioBoard.ts"
import { settled } from "../_helpers/codevalancheSettledPage.mts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const frame = (pageId: string, x: number, more = {}) => ({ pageId, version: 1, name: pageId, x, y: 0, width: 90, height: 60, locked: false, ...more })
const note = (id: string, text: string, x = 0) => ({ id, kind: "note" as const, text, x, y: 0 })
const first = { boardId: "b1", title: "Landing", version: 1, chosen: null, frames: [frame("p1", 0), frame("p2", 100)], notes: [note("n1", "Old")] }

/**
 * A project with the engine's own rules (pages_boards.rs): a repeated request
 * gets its first answer, another version is refused, nothing is written then.
 * `cut` ends the n-th request before it arrives or loses its answer.
 */
async function openBoard(t: TestContext, cut?: { at: number; answered: boolean }) {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { useStudioBoard } from "@/app/studio/_components/useStudioBoard"
      const first = ${JSON.stringify(first)}, cut = ${JSON.stringify(cut ?? null)}
      const store = window.store = { board: first, seen: {}, requests: 0, stale: 0 }
      const answer = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })
      function reply(init) {
        if (init?.method !== "POST") return answer({ ok: true, workspaceId: "ws1", board: store.board, versions: [store.board.version] })
        const { board, requestId } = JSON.parse(init.body), prior = store.seen[requestId]
        if (prior) return prior.body === init.body ? answer({ ok: true, workspaceId: "ws1", board: prior.board }) : answer({ ok: false }, 400)
        if (JSON.stringify(board).length > 65536) return answer({ ok: false, code: "invalid_publication", pageIssue: "board_too_large" }, 400)
        if (board.version !== store.board.version) { store.stale++; return answer({ ok: false, code: "board_version_conflict" }, 409) }
        store.board = { ...board, version: board.version + 1, frames: board.frames.map(f => ({ ...f, version: 1 })) }
        store.seen[requestId] = { body: init.body, board: store.board }
        return answer({ ok: true, workspaceId: "ws1", board: store.board })
      }
      window.fetch = async (url, init) => {
        const hit = window.armed && ++store.requests === cut?.at
        if (hit && !cut.answered) throw new TypeError("cut")
        const response = reply(init)
        if (hit) throw new TypeError("cut")
        return response
      }
      const nothing = () => {}
      function App() {
        const file = window.file = useStudioBoard("ws1", "b1", first, nothing)
        return <output>{JSON.stringify([file.error, file.writing, file.canUndo])}</output>
      }
      createRoot(document.getElementById("root")).render(<App />)
      window.__ready = true
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  }))
  const run = async (code: string) => { await page.evaluate(code + ";0"); await settled(page) }
  const state = () => page.evaluate(() => {
    const { file, store } = window as any
    const brief = (b: any) => ({ frames: b.frames.map((f: any) => f.pageId + "@" + f.x), notes: b.notes.map((n: any) => n.text) })
    return { screen: brief(file.board), project: brief(store.board), error: file.error, stale: store.stale, requests: store.requests, canUndo: file.canUndo }
  })
  await settled(page)
  await run("window.armed=true")
  return { errors, run, state }
}
const theirs = `store.board={...store.board,version:2,frames:store.board.frames.map(f=>f.pageId==="p2"?{...f,x:500}:f),notes:[...store.board.notes,{id:"t1",kind:"note",text:"Theirs",x:9,y:9}]}`
const mine = `file.change({...file.board,frames:file.board.frames.map(f=>f.pageId==="p1"?{...f,x:30}:f),notes:[...file.board.notes,{id:"m1",kind:"note",text:"Mine",x:1,y:1}]})`
const both = { frames: ["p1@30", "p2@500"], notes: ["Old", "Mine", "Theirs"] }

test("an edit made while the board changed elsewhere keeps both edits", async t => {
  const { errors, run, state } = await openBoard(t)
  await run(theirs)
  await run(mine)
  const now = await state()
  assert.deepEqual([now.screen, now.project, now.error, now.stale], [both, both, null, 1])
  // Undo has no step that would take the other side's note away.
  await run("file.undo()")
  assert.deepEqual((await state()).project, both)
  assert.deepEqual(errors, [])
})

test("edits already waiting behind the refused one do not remove what the other side added", async t => {
  const { run, state } = await openBoard(t)
  await run(theirs)
  await run(`${mine};file.change({...file.board,title:"Landing",frames:[{...file.board.frames[0],x:30},file.board.frames[1]].map(f=>f.pageId==="p1"?{...f,x:70}:f),notes:file.board.notes})`)
  const now = await state()
  assert.equal(now.error, null)
  assert.ok(now.project.notes.includes("Theirs"))
  assert.deepEqual(now.project.frames, ["p1@70", "p2@500"])
  assert.deepEqual(now.screen, now.project)
  await run("file.undo()")
  assert.ok((await state()).project.notes.includes("Theirs"))
})

for (const answered of [false, true]) for (const at of [1, 2, 3]) {
  test(`${answered ? "a lost answer to" : "a cut before"} request ${at} of the merge, then Retry, still keeps both edits once`, async t => {
    const { run, state } = await openBoard(t, { at, answered })
    await run(theirs)
    await run(mine)
    const stopped = await state()
    assert.equal(stopped.error, "studio.artifacts.saveFailure")
    assert.ok(stopped.project.notes.includes("Theirs") && stopped.screen.notes.includes("Mine"))
    await run("file.retry()")
    const now = await state()
    assert.deepEqual([now.screen, now.project, now.error], [both, both, null])
  })
}

for (const elsewhere of [false, true]) test(`a board refused as too large is saved once its note is shortened${elsewhere ? ", beside what someone else added" : ""}`, async t => {
  const { run, state } = await openBoard(t)
  if (elsewhere) await run(theirs)
  await run(`file.change({...file.board,notes:[...file.board.notes,{id:"m1",kind:"note",text:"a".repeat(70000),x:1,y:1}]})`)
  assert.equal((await state()).error, "studio.artifacts.boardTooLarge", "it says to shorten a note")
  await run(`file.change({...file.board,notes:file.board.notes.map(n=>n.id==="m1"?{...n,text:"Short"}:n)})`)
  const now = await state()
  assert.equal(now.error, null)
  assert.deepEqual(now.screen, now.project)
  assert.deepEqual([...now.project.notes].sort(), elsewhere ? ["Old", "Short", "Theirs"] : ["Old", "Short"])
})

test("each kind of edit on both sides of one board", () => {
  const board = (more: Partial<StudioBoard>): StudioBoard => ({ ...first, ...more })
  const merge = (mine: Partial<StudioBoard>, theirs: Partial<StudioBoard>, from: Partial<StudioBoard> = {}) => {
    const b = mergeBoard(board(from), board(mine), board({ version: 2, ...theirs }), () => "copy")
    return { version: b.version, frames: b.frames.map(f => f.pageId + "@" + f.x), notes: b.notes.map(n => n.id + ":" + n.text), chosen: b.chosen }
  }
  const p1 = frame("p1", 0), p2 = frame("p2", 100)
  assert.deepEqual(merge({ notes: [note("n1", "Mine")] }, { notes: [note("n1", "Theirs")] }).notes, ["n1:Theirs", "copy:Mine"])
  assert.deepEqual(merge({ notes: [note("n1", "Same")] }, { notes: [note("n1", "Same")] }).notes, ["n1:Same"])
  assert.deepEqual(merge({ notes: [] }, { notes: [note("n1", "Theirs")] }).notes, ["n1:Theirs"])
  assert.deepEqual(merge({ notes: [note("n1", "Mine")] }, { notes: [] }).notes, ["n1:Mine"])
  assert.deepEqual(merge({ notes: [] }, { notes: [note("n1", "Old", 5)] }).notes, [])
  assert.deepEqual(merge({ frames: [frame("p1", 30), p2], chosen: "p2" }, { frames: [p1] }), { version: 2, frames: ["p1@30"], notes: ["n1:Old"], chosen: null })
  assert.deepEqual(merge({ frames: [p1] }, { frames: [p1, frame("p2", 7), frame("p3", 200)] }).frames, ["p1@0", "p3@200"])
  // A frame being created stays last: that is where its page id is read back.
  assert.deepEqual(merge({ frames: [p1, p2, frame("", 9)] }, { frames: [p1, p2, frame("p3", 200)] }).frames, ["p1@0", "p2@100", "p3@200", "@9"])
})
