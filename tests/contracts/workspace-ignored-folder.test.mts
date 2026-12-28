import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheStudioIgnoredFolderLoader } from "../../app/studio/_components/codevalancheStudioIgnoredFolderLoader.ts"

const file = { name: "a.txt", path: "cache/a.txt", kind: "file", ignored: true, size: 2, diagnostic: "future" }
const unreadable = { name: "bad", path: "cache/bad", kind: "unknown" }
const read = () => createCodevalancheStudioIgnoredFolderLoader("project")("cache", new AbortController().signal)
function response(entries: unknown[], extra: Record<string, unknown> = {}) {
  return Response.json({ ok: true, folder: { path: "cache", entries, truncated: false, ...extra } })
}

test("ignored folder retains readable rows and unfamiliar diagnostics", async t => {
  t.mock.method(globalThis, "fetch", async () => response([null, file, unreadable], { diagnostics: [{ code: "new" }] }))
  const listing = await read()
  assert.deepEqual(listing.entries, [file])
  assert.equal(listing.truncated, true)
  assert.deepEqual(Reflect.get(listing, "diagnostics"), [{ code: "new" }])
})

test("ignored folder keeps nested readable rows and marks the affected directory", async t => {
  const child = { ...file, path: "cache/dir/a.txt" }
  const folder = { name: "dir", path: "cache/dir", kind: "directory", children: [false, child] }
  t.mock.method(globalThis, "fetch", async () => response([folder]))
  const listing = await read()
  assert.deepEqual(listing.entries, [{ ...folder, children: [child], truncated: true }])
  assert.equal(listing.truncated, true)
})

for (const [label, answer] of Object.entries({
  mismatch: () => response([file], { path: "other" }),
  unrelated: () => response([{ ...file, path: "other/a.txt" }]),
  contradictory: () => Response.json({ ok: true, folder: { entries: [file] }, errorCode: "failed" }),
  selfPath: () => response([{ ...file, path: "cache/.", name: "." }]),
  unreadable: () => response([unreadable]),
  refused: () => Response.json({ ok: false, folder: { entries: [file] } }),
})) test("ignored folder rejects " + label, async t => {
  t.mock.method(globalThis, "fetch", async () => answer())
  await assert.rejects(read(), { message: "codevalanche_workspace_tree_folder_unavailable" })
})

test("ignored folder accepts a genuinely empty legacy answer", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, folder: { entries: [] } }))
  const listing = await read()
  assert.deepEqual(listing.entries, [])
  assert.equal(listing.truncated, false)
})
