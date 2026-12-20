import assert from "node:assert/strict"
import crypto from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, openSync, closeSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import * as activation from "../../lib/ai/runtimePackActivation.ts"

function lab(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "pack-lifecycle-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const archive = Buffer.from("small archive fixture")
  const binary = "candidate binary"
  const sha = (bytes: string | Buffer) => crypto.createHash("sha256").update(bytes).digest("hex")
  const descriptor = { format: "codevalanche-runtime-pack/v1", packId: "fixture-pack", engine: "fixture", engineVersion: "1.0.0", packRevision: 1,
    os: ["windows"], arch: ["x64"], accelerators: ["cpu"], artifactFormats: ["gguf"], operations: ["chat"], protocolVersions: [1], entrypoint: "server.exe",
    payload: [{ file: "server.exe", sizeBytes: Buffer.byteLength(binary), sha256: sha(binary) }] }
  const descriptorText = JSON.stringify(descriptor)
  const keys = crypto.generateKeyPairSync("ed25519")
  const input = { stateRoot: path.join(root, "state"), workingRoot: path.join(root, "work"), descriptorText,
    descriptorSignature: crypto.sign(null, Buffer.from(descriptorText), keys.privateKey).toString("base64"), publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    source: { format: "codevalanche-runtime-pack-source/v1", packId: "fixture-pack", descriptorFile: "fixture.json", descriptorSha256: sha(descriptorText),
      archive: { file: "fixture.tgz", format: "tgz", payloadRoot: "package", url: "https://example.invalid/fixture.tgz", sizeBytes: archive.length, sha256: sha(archive), sha512: crypto.createHash("sha512").update(archive).digest("base64") },
      publisher: { kind: "codevalanche-ed25519+github", repository: "ggml-org/llama.cpp", tag: "b10453", commit: "fixture", signatureFile: "fixture.sig" } } } as const
  let downloads = 0
  let publishedPath = ""
  const dependencies = {
    downloadArchive: async (request: { destinationPath: string }) => { downloads++; publishedPath = request.destinationPath; writeFileSync(publishedPath, archive); return { kind: "published" as const, path: publishedPath, sha256: sha(archive), bytes: archive.length, resumed: false } },
    extractArchive: async (_archive: string, extractionRoot: string) => { mkdirSync(path.join(extractionRoot, "package"), { recursive: true }); writeFileSync(path.join(extractionRoot, "package", "server.exe"), binary) },
  }
  return { input, dependencies, root, downloads: () => downloads, publishedPath: () => publishedPath }
}

test("a second concurrent install refuses busy before another download or pointer mutation", async t => {
  const f = lab(t)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const first = activation.installCodevalancheOnDemandRuntimePack(f.input, { ...f.dependencies, downloadArchive: async request => { entered(); await held; return f.dependencies.downloadArchive(request) } })
  await started
  assert.equal(activation.garbageCollectCodevalancheRuntimePacks(f.input.stateRoot, "fixture-pack").code, "runtime_pack_busy")
  const second = await activation.installCodevalancheOnDemandRuntimePack(f.input, f.dependencies)
  release()
  const result = await first
  assert.equal(second.ok, false)
  if (!second.ok) assert.equal(second.code, "runtime_pack_busy")
  assert.equal(result.ok, true)
  assert.equal(f.downloads(), 1)
})

test("archive and payload destinations cannot escape their owned roots", async t => {
  const f = lab(t)
  for (const archive of [{ ...f.input.source.archive, file: "../escape.tgz" }, { ...f.input.source.archive, payloadRoot: "../../escape" }]) {
    const result = await activation.installCodevalancheOnDemandRuntimePack({ ...f.input, source: { ...f.input.source, archive } }, f.dependencies)
    assert.equal(result.ok, false)
    assert.equal(f.downloads(), 0)
  }
})

test("canary failure writes no pointer; success promotes only after proof and removes the archive", async t => {
  const f = lab(t)
  let called = 0
  const failed = await activation.installCodevalancheOnDemandRuntimePack({ ...f.input, canary: async () => { called++; return false } }, f.dependencies)
  assert.equal(called, 1)
  assert.equal(failed.ok, false)
  if (!failed.ok) assert.equal(failed.code, "canary_failed")
  assert.equal(activation.readCodevalancheRuntimePackActivePointer(f.input.stateRoot, "fixture-pack"), null)
  assert.equal(existsSync(f.publishedPath()), false)
  const succeeded = await activation.installCodevalancheOnDemandRuntimePack({ ...f.input, canary: async () => { called++; assert.equal(activation.readCodevalancheRuntimePackActivePointer(f.input.stateRoot, "fixture-pack"), null); return true } }, f.dependencies)
  assert.equal(succeeded.ok, true)
  assert.equal(called, 2)
  assert.equal(existsSync(f.publishedPath()), false)
})

test("an activated pack has no door back to bundled or to a previous pack: it stays active", async t => {
  // Owner, 11 Oct 2026: no revert anywhere. Only the install's own rollback of
  // a failed canary remains, inside the install.
  const f = lab(t)
  assert.equal((await activation.installCodevalancheOnDemandRuntimePack(f.input, f.dependencies)).ok, true)
  const active = activation.readCodevalancheRuntimePackActivePointer(f.input.stateRoot, "fixture-pack")
  assert.ok(active)
  assert.equal(Object.keys(activation).some(name => /^revert/u.test(name)), false)
  assert.deepEqual(activation.readCodevalancheRuntimePackActivePointer(f.input.stateRoot, "fixture-pack"), active)
})

test("a candidate changed by its canary never becomes an active pointer", async t => {
  const f = lab(t)
  const result = await activation.installCodevalancheOnDemandRuntimePack({ ...f.input, canary: async (_descriptor, root) => { writeFileSync(path.join(root, "server.exe"), "changed candidate"); return true } }, f.dependencies)
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.code, "payload_invalid")
  assert.equal(activation.readCodevalancheRuntimePackActivePointer(f.input.stateRoot, "fixture-pack"), null)
})

test("startup garbage collection preserves active and previous directories and anchors", async t => {
  const f = lab(t)
  assert.equal((await activation.installCodevalancheOnDemandRuntimePack(f.input, f.dependencies)).ok, true)
  const active = activation.readCodevalancheRuntimePackActivePointer(f.input.stateRoot, "fixture-pack")!
  const parent = path.dirname(active.payloadRoot)
  const stale = path.join(parent, "fixture-pack-r99")
  mkdirSync(stale); writeFileSync(path.join(stale, "file"), "stale")
  writeFileSync(`${active.payloadRoot}.manifest.json`, "retained anchor")
  const previousRoot = path.join(parent, "fixture-pack-r2")
  mkdirSync(previousRoot); writeFileSync(path.join(previousRoot, "server.exe"), "previous candidate")
  const previousDescriptor = { ...active.descriptor, packRevision: 2 }
  const previous = { ...active, packRevision: 2, descriptor: previousDescriptor, descriptorSha256: crypto.createHash("sha256").update(JSON.stringify(previousDescriptor)).digest("hex"), payloadRoot: previousRoot }
  writeFileSync(path.join(f.input.stateRoot, "runtime-packs", "previous-fixture-pack.json"), JSON.stringify(previous))
  const held = openSync(path.join(previousRoot, "server.exe"), "r")
  t.after(() => closeSync(held))
  const collect = (activation as Record<string, unknown>).garbageCollectCodevalancheRuntimePacks
  assert.equal(typeof collect, "function")
  if (typeof collect !== "function") return
  assert.equal(collect(f.input.stateRoot, "fixture-pack").ok, true)
  assert.equal(existsSync(stale), false)
  assert.equal(readFileSync(path.join(active.payloadRoot, "server.exe"), "utf8"), "candidate binary")
  assert.equal(readFileSync(`${active.payloadRoot}.manifest.json`, "utf8"), "retained anchor")
  assert.equal(readFileSync(path.join(previousRoot, "server.exe"), "utf8"), "previous candidate")
})

test("a downloader refusal keeps its own code: transfer faults are download_failed, archive faults archive_invalid", async t => {
  // Live bug (11 Oct 2026): every non-publication was archive_invalid, which hid a relay that never reached the archive.
  const f = lab(t)
  const refusedWith = (code: string) => activation.installCodevalancheOnDemandRuntimePack(f.input, { ...f.dependencies,
    downloadArchive: async () => ({ kind: "refused", code, detail: "https://example.invalid/fixture.tgz C:\Users\someone", staging: "absent" }) })
  const transfer = await refusedWith("http_status_unexpected")
  assert.equal(transfer.ok, false)
  if (!transfer.ok) {
    assert.equal(transfer.code, "download_failed")
    assert.match(transfer.detail, /http_status_unexpected/)
    assert.match(transfer.detail, /^[a-z0-9_]+$/, "codes only: the downloader's own message never reaches the detail")
  }
  const digest = await refusedWith("digest_mismatch")
  assert.equal(digest.ok, false)
  if (!digest.ok) assert.equal(digest.code, "archive_invalid")
  assert.equal(activation.readCodevalancheRuntimePackActivePointer(f.input.stateRoot, "fixture-pack"), null)
})
