import test from "node:test"
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { desktopProjects } from "../../app/studio/_components/video/desktopProjects.ts"
import { apply, init } from "../../lib/desktop/video/model.ts"

const scope = JSON.stringify(["test", "user", "project", "Q:\\synthetic", "thread"])
const chunk = 512 * 1024
const id = randomUUID(), token = randomUUID()
const key = createHash("sha256").update(scope).digest("hex")
const media = new Uint8Array(chunk + 53)
media.set([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109])
media[chunk] = 77
function saveData() {
  const file = new File([media], "Probă.mp4", { type: "video/mp4", lastModified: 420 })
  const history = apply(init(4400, "youtube"), [{type: "split", id: "s0", atMs: 1800}], "Divide")
  return { file, history, marker: 1900, activePlatform: "youtube" as const }
}
type Request = Record<string, unknown> & { op: string }
function attach(invoke: (request: Request) => unknown) {
  Object.defineProperty(globalThis, "window", {
    configurable: true, value: {codevalancheDesktop: {windowControls: {mixProjects: invoke}}},
  })
  return desktopProjects(scope)!
}
test.afterEach(() => { Reflect.deleteProperty(globalThis, "window") })

test("Mix desktop is opt-in and rejects an incomplete Studio identity or a path-shaped id before I/O", async () => {
  assert.equal(desktopProjects(scope), null)
  let calls = 0
  const store = attach(() => { calls++ })
  for (const bad of ["", "[]", '["org",null,"p","w","t"]', '["org","user","p","w",""]']) {
    await assert.rejects(desktopProjects(bad)!.list(), /mix_project_scope/)
  }
  await assert.rejects(store.open("../project.json"), /mix_project_corrupt/)
  await assert.rejects(store.remove(id, 0), /mix_project_conflict/)
  const ctrl = new AbortController()
  ctrl.abort()
  await assert.rejects(store.save(saveData(), ctrl.signal), /abort/i)
  assert.equal(calls, 0)
})

test("explicit create streams slices, reopening preserves undo, and updates never resend the movie", async () => {
  const input = saveData()
  Object.defineProperty(input.file, "arrayBuffer", {value: () => { throw Error("full read") }})
  const recent = { version: 2, scope: key, id, revision: 1, durationMs: 4400, size: media.length, updatedAt: 4, name: "Probă" }
  const ops: string[] = []
  let edit: unknown
  const store = attach(async r => {
    ops.push(r.op)
    assert.equal(r.scope, scope)
    switch (r.op) {
      case "begin":
        assert.equal(r.name, "Probă")
        assert.equal(r.fileName, input.file.name)
        assert.equal(r.size, media.length)
        return {id, token}
      case "append": {
        assert.equal(r.token, token)
        const offset = Number(r.offset)
        assert.ok(offset === 0 || offset === chunk)
        const bytes = Buffer.from(String(r.data), "base64")
        assert.deepEqual(new Uint8Array(bytes), media.slice(offset, offset + chunk))
        return offset + bytes.length
      }
      case "commit": edit = r.edit; return recent
      case "list": return [recent]
      case "get": return {token, recent, edit, fileName: input.file.name, lastModified: 420}
      case "read":
        assert.equal(r.token, token)
        return Buffer.from(media.slice(Number(r.offset), Number(r.offset) + chunk)).toString("base64")
      case "update":
        if (r.revision !== 1) throw "mix_project_conflict"
        return {...recent, revision: 2}
      case "rename": return {...recent, name: r.name, revision: 3}
      case "delete": return null
      default: throw Error("unexpected " + r.op)
    }
  })
  assert.deepEqual(ops, [])
  const item = await store.save(input)
  assert.deepEqual(ops, ["begin", "append", "append", "commit"])
  assert.deepEqual(await store.list(), [item])
  const loaded = await store.open(id)
  assert.equal(loaded.version, 2)
  assert.deepEqual(loaded.history, input.history)
  assert.deepEqual(new Uint8Array(await loaded.file.arrayBuffer()), media)
  assert.equal(loaded.file.name, input.file.name)
  assert.equal(loaded.file.lastModified, 420)
  const updated = await desktopProjects(scope)!.save({...loaded, marker: 500})
  assert.equal(updated.revision, 2)
  const renamed = await store.rename(id, updated.revision, "  Subtitrare  ")
  assert.equal(renamed.name, "Subtitrare")
  await assert.rejects(store.save({...input, id, revision: 3}), /mix_project_conflict/)
  await assert.rejects(store.save({...saveData(), id, revision: 3}), /mix_project_source/)
  await assert.rejects(store.save({...input, id, revision: 3, history: init(9100,"youtube")}), /mix_project_source/)
  await store.remove(id, renamed.revision)
  assert.deepEqual(ops.slice(4), ["list","get","read","read","update","rename","update","delete"])
})

test("aborting mid-transfer releases the native stage without committing", async () => {
  const controller = new AbortController()
  const ops: string[] = []
  const store = attach(r => {
    ops.push(r.op)
    if (r.op === "begin") return {id, token}
    if (r.op === "append") { controller.abort(); return chunk }
    if (r.op === "abort") assert.equal(r.token,token)
  })
  await assert.rejects(store.save(saveData(), controller.signal), /abort/i)
  assert.deepEqual(ops, ["begin","append","abort"])
})

test("incomplete acknowledgments and foreign records fail closed", async () => {
  const ops: string[] = []
  const store = attach(r => {
    ops.push(r.op)
    if (r.op === "begin") return {id, token}
    if (r.op === "append") return 7
    if (r.op === "get") return {token, recent:{version: 2, id, scope: "foreign"}}
  })
  await assert.rejects(store.save(saveData()), /mix_project_source/)
  await assert.rejects(store.open(id), /mix_project_corrupt/)
  assert.deepEqual(ops, ["begin","append","abort","get","abort"])
})
