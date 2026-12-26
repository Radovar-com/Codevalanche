import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import * as registry from "../../lib/ai/runtimePackRegistry.ts"
import * as pins from "../../lib/desktop/codevalancheDesktopCodexCliCliPin.ts"
import { overrideCodevalancheTrustAnchorsForTests } from "../../lib/desktop/codevalancheDesktopTrustAnchors.ts"

const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex")

function fixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "signed-runtime-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const resourcesPath = path.join(root, "resources")
  const runtimePacksRoot = path.join(resourcesPath, "runtime-packs")
  const stateRoot = path.join(root, "state")
  const payloadRoot = path.join(stateRoot, "runtime-packs", "payloads", "codex-cli-win32-x64-r160")
  mkdirSync(runtimePacksRoot, { recursive: true })
  mkdirSync(path.join(payloadRoot, "bin"), { recursive: true })
  const binary = "signed candidate fixture"
  const executablePath = path.join(payloadRoot, "bin", "codex.exe")
  writeFileSync(executablePath, binary)
  const compiled = registry.listCodevalancheRuntimePackSources()[0]!
  const descriptor = JSON.parse(readFileSync(path.join(process.cwd(), "desktop", "runtime-packs", compiled.descriptorFile), "utf8"))
  descriptor.engineVersion = "0.160.0"
  descriptor.packRevision = 160
  descriptor.payload = [{ file: "bin/codex.exe", sizeBytes: Buffer.byteLength(binary), sha256: hash(binary) }]
  const descriptorText = JSON.stringify(descriptor)
  const manifest = {
    schema: "codevalanche.harness-manifest@1", revision: 2, channel: "recommended",
    generatedAt: "2026-08-01T00:00:00Z", expiresAt: "2026-08-02T00:00:00Z",
    npmPins: { schema: "codevalanche.cli-update.qualified-pins@1", generated: "fixture", packages: [] },
    codexPack: { cliVersion: "0.160.0", descriptor: descriptorText, descriptorSha256: hash(descriptorText), executableSha256: hash(binary),
      archive: { sizeBytes: 1, sha256: "a".repeat(64), sha512: Buffer.alloc(64).toString("base64") },
      publisher: { version: "0.160.0-win32-x64", npmSignature: "YQ==", thumbprintSha256: "b".repeat(64) } },
  }
  const bytes = JSON.stringify(manifest)
  const key = generateKeyPairSync("ed25519")
  // CV-020: a key file can only narrow the compiled anchors; the fixture key is named in code.
  t.after(overrideCodevalancheTrustAnchorsForTests({ harness: [key.publicKey.export({ type: "spki", format: "pem" }).toString()] }))
  writeFileSync(path.join(runtimePacksRoot, "codevalanche-harness-manifest-trusted-keys.json"), JSON.stringify({ schema: "codevalanche.harness-manifest.trusted-keys@1",
    keys: [{ id: "test-owner", role: "owner", publicKeyPem: key.publicKey.export({ type: "spki", format: "pem" }).toString() }] }))
  const anchor = `${payloadRoot}.manifest.json`
  writeFileSync(anchor, bytes)
  writeFileSync(`${anchor}.sig`, sign(null, Buffer.from(`codevalanche.harness-manifest@1\n${bytes}`), key.privateKey).toString("base64"))
  const pointerPath = path.join(stateRoot, "runtime-packs", "active-codex-cli-win32-x64.json")
  const pointer = { format: "codevalanche-runtime-pack-activation/v1", packId: descriptor.packId,
    packRevision: descriptor.packRevision, descriptorSha256: hash(JSON.stringify(descriptor)), payloadRoot,
    activatedAt: "2026-08-01T00:00:00Z", descriptor }
  writeFileSync(pointerPath, JSON.stringify(pointer))
  const readPublisherIdentity = () => ({ status: "valid", subjectSha256: compiled.publisher.kind === "authenticode+npm" ? compiled.publisher.subjectSha256 : null, thumbprintSha256: "b".repeat(64) })
  const resolve = () => registry.resolveCodevalancheRuntimePackById(descriptor.packId, { stateRoot, resourcesPath, readPublisherIdentity })
  return { resolve, anchor, pointer, pointerPath, executablePath, binary, resourcesPath, stateRoot }
}

test("an activated signed anchor resolves after recommendation expiry and accepted-store replacement", t => {
  const f = fixture(t)
  mkdirSync(path.join(f.stateRoot, "harness-manifest"), { recursive: true })
  writeFileSync(path.join(f.stateRoot, "harness-manifest", "accepted.json"), "new recommendation is unrelated")
  assert.equal(f.resolve()?.entrypointPath, f.executablePath)
  assert.equal(f.resolve()?.descriptor.engineVersion, "0.160.0")
})

test("edited anchor, pointer and member each fail closed", t => {
  const f = fixture(t)
  assert.ok(f.resolve())
  const original = readFileSync(f.anchor, "utf8")
  writeFileSync(f.anchor, original.replace("0.160.0", "0.161.0"))
  assert.equal(f.resolve(), null)
  writeFileSync(f.anchor, original)
  writeFileSync(f.pointerPath, JSON.stringify({ ...f.pointer, payloadRoot: path.dirname(f.pointer.payloadRoot) }))
  assert.equal(f.resolve(), null)
  writeFileSync(f.pointerPath, JSON.stringify(f.pointer))
  writeFileSync(f.executablePath, "tampered candidate bytes")
  assert.equal(f.resolve(), null)
})

test("trusted runtime returns one immutable version/hash/path selection and finite bundled fallback", t => {
  const f = fixture(t)
  const resolver = (pins as Record<string, unknown>).resolveCodevalancheDesktopCodexCliTrustedRuntime
  assert.equal(typeof resolver, "function")
  if (typeof resolver !== "function") return
  const input = { stateRoot: f.stateRoot, resourcesPath: f.resourcesPath, platform: "win32", arch: "x64",
    deps: { resolveActivePack: f.resolve, resolveBundledExecutable: () => "C:\\fixture\\bundled\\codex.exe" } }
  const selected = resolver(input)
  assert.deepEqual(selected, { executablePath: f.executablePath, version: "0.160.0", sha256: hash(f.binary), source: "active-pack" })
  assert.equal(Object.isFrozen(selected), true)
  writeFileSync(f.executablePath, "tampered candidate bytes")
  assert.deepEqual(resolver(input), { executablePath: "C:\\fixture\\bundled\\codex.exe", version: "0.179.0",
    sha256: pins.resolveCodevalancheDesktopCodexCliTrustedCliSha256("win32", "x64"), source: "bundled", fallbackReason: "runtime_pack_verification_failed" })
})
