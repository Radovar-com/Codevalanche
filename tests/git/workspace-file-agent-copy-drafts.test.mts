import assert from "node:assert/strict"
import test from "node:test"
import { hasAgentHandoffDirtyEditors } from "../../app/studio/_components/agentHandoffDirtyEditors.ts"
import { createAgentCopyEditorFixture } from "../_helpers/codevalancheAgentCopyEditorFixture.mts"

const OLD_KEY = "codevalanche:editor-draft:v1:ws:demo.txt"
const oldDraft = (content: string, baseline = "same") =>
  JSON.stringify({ version: 1, content, baseline, savedAt: "2026-12-20T10:00:00.000Z" })

test("text typed in an agent's copy stays with that copy and never reaches the project's file", async () => {
  const editor = createAgentCopyEditorFixture()
  editor.open("agent")
  assert.deepEqual(editor.type("typed in the copy"), { text: "typed in the copy", dirty: true, conflict: null })
  assert.equal((await editor.save()).text, "typed in the copy", "the refused save keeps the text")
  assert.equal(editor.errors.length, 1)

  assert.deepEqual(editor.open("ordinary"), { text: "same", dirty: false, conflict: null }, "the project shows its own file")
  assert.deepEqual(editor.open("second"), { text: "same", dirty: false, conflict: null }, "so does another agent's copy")
  editor.open("ordinary")
  editor.type("typed in the project")
  assert.equal((await editor.save()).dirty, false)
  assert.equal(editor.project["demo.txt"], "typed in the project")

  assert.deepEqual(editor.open("agent"), { text: "typed in the copy", dirty: true, conflict: null }, "back in the copy its text is there")
  assert.equal(editor.copies.agent!["demo.txt"], "same")
  editor.close()
})

test("two conversations in the project folder share one draft, and it survives closing the editor", async () => {
  const editor = createAgentCopyEditorFixture()
  editor.type("half a sentence")
  assert.equal(editor.open("another ordinary one").text, "half a sentence")
  editor.close()
  assert.equal(JSON.parse(editor.storage.get(OLD_KEY)!).content, "half a sentence")
  assert.equal(JSON.parse(editor.storage.get(OLD_KEY)!).root, "project")
})

test("a draft that does not say whose file it changed is offered, not applied, and kept until the person chooses", async () => {
  const editor = createAgentCopyEditorFixture()
  editor.storage.set(OLD_KEY, oldDraft("old text"))
  for (const conversation of ["agent", "ordinary", "second", "ordinary"]) {
    if (conversation === "ordinary") editor.open("agent")
    assert.deepEqual(editor.open(conversation), { text: "old text", dirty: true, conflict: "external_edit" }, conversation)
    await editor.poll()
    assert.equal(editor.look().conflict, "external_edit", "a file equal to the draft's base does not settle it")
  }
  assert.deepEqual(editor.requests.filter(request => request.method !== "GET"), [])
  assert.equal(editor.storage.get(OLD_KEY), oldDraft("old text"))
  await editor.resolve("keep_ours")
  assert.equal(editor.project["demo.txt"], "old text")
  assert.equal(editor.look().dirty, false)
  assert.equal(editor.storage.has(OLD_KEY), false)
  assert.equal(editor.open("agent").text, "same")
  editor.close()
})

test("an edited offer that nobody settled is offered again", () => {
  const editor = createAgentCopyEditorFixture()
  editor.storage.set(OLD_KEY, oldDraft("old text"))
  editor.open("agent"); editor.open("ordinary")
  editor.type("old text, edited")
  editor.open("agent")
  assert.deepEqual(editor.open("ordinary"), { text: "old text, edited", dirty: true, conflict: "external_edit" })
  editor.close()
})

test("text typed in a copy that is removed meanwhile is offered beside the project's file, never saved over it", async () => {
  const editor = createAgentCopyEditorFixture()
  editor.open("agent")
  editor.type("typed in the copy")
  editor.copies.agent = undefined
  await editor.save()
  assert.equal(editor.project["demo.txt"], "same", "the copy is gone, and its text is still not the project's")
  assert.deepEqual(editor.open("agent"), { text: "typed in the copy", dirty: true, conflict: "external_edit" })
  await editor.resolve("reload_theirs")
  assert.deepEqual(editor.look(), { text: "same", dirty: false, conflict: null })
  editor.open("ordinary")
  assert.deepEqual(editor.open("agent"), { text: "same", dirty: false, conflict: null }, "the choice is remembered")
  editor.close()
})

test("a copy's stored draft counts as unsaved work of its project", () => {
  const editor = createAgentCopyEditorFixture()
  editor.open("agent")
  editor.type("typed in the copy")
  editor.close()
  const keys = [...editor.storage.keys()]
  const storage = { length: keys.length, key: (at: number) => keys[at] ?? null, getItem: (key: string) => editor.storage.get(key) ?? null }
  assert.equal(hasAgentHandoffDirtyEditors("ws", storage), true)
  assert.equal(hasAgentHandoffDirtyEditors("other", storage), false)
})

test("cancel and flush settle a pending draft exactly once", async () => {
  const { scheduleEditorDraft } = await import("../../app/studio/_components/containers/fileEditorDraftStore.ts")
  const writes: string[] = []
  const discarded = scheduleEditorDraft(() => writes.push("discarded"))
  discarded.cancel()
  discarded.flush()
  const last = scheduleEditorDraft(() => writes.push("last"))
  assert.equal(last.isPending(), true)
  last.flush()
  last.cancel()
  last.flush()
  assert.equal(last.isPending(), false)
  assert.deepEqual(writes, ["last"])
})

for (const mode of ["throws", "rejects"] as const) {
  test("the original edit survives when the lock service " + mode + " and the tab hint is read-only", async () => {
    const { createCodevalancheStudioEditorDrafts } = await import("../../app/studio/_components/containers/fileEditorDraftStore.ts")
    const id = { workspaceId: "test-lock-" + mode, agentCopy: null, path: "demo.txt" }
    const original = {
      version: 1, root: "project", content: "first", baseline: "disk", editor: "owner",
      savedAt: "2026-12-20T10:00:00.000Z", guarded: true,
    }
    let raw = JSON.stringify(original)
    const storage = {
      getItem: () => raw,
      setItem: (_key: string, value: string) => { raw = value },
      removeItem: () => assert.fail("must preserve the other edit"),
    }
    const blocked = () => {
      if (mode === "throws") throw new Error("blocked")
      return Promise.reject(new Error("blocked"))
    }
    const globals = globalThis as { window?: unknown }
    const previous = globals.window
    globals.window = {
      navigator: { locks: { request: blocked, query: blocked } },
      sessionStorage: {
        getItem: () => original.editor,
        setItem: () => { throw new Error("read only") },
      },
    }
    const drafts = createCodevalancheStudioEditorDrafts()
    const stop = drafts.observe()
    try {
      assert.equal(drafts.find(storage, id, null)?.draft.content, "first")
      drafts.showing("first")
      await new Promise(resolve => setImmediate(resolve))
      assert.ok(drafts.save(storage, id, { content: "second", baseline: "disk", savedAt: "2026-12-20T11:00:00.000Z" }))
      assert.equal(JSON.parse(raw).guarded, undefined)
      assert.deepEqual(JSON.parse(raw).others, [original])
      assert.equal(createCodevalancheStudioEditorDrafts().find(storage, id, null)?.draft.content, "second")
      assert.ok(drafts.clear(storage, id))
      assert.deepEqual(JSON.parse(raw), original)
      assert.equal(createCodevalancheStudioEditorDrafts().find(storage, id, null), null)
    } finally {
      stop()
      if (previous === undefined) delete globals.window
      else globals.window = previous
    }
  })
}
