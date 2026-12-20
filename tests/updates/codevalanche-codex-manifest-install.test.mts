import assert from "node:assert/strict"
import crypto from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import * as runtimePackActivation from "../../lib/ai/runtimePackActivation.ts"
import { installCodevalancheOnDemandRuntimePack, readCodevalancheRuntimePackActivePointer } from "../../lib/ai/runtimePackActivation.ts"
import { listCodevalancheRuntimePackSources, resolveCodevalancheRuntimePackById } from "../../lib/ai/runtimePackRegistry.ts"
import { resolveCodevalancheHarnessCodexPackSource } from "../../lib/desktop/codevalancheDesktopHarnessManifest.ts"
import { overrideCodevalancheTrustAnchorsForTests } from "../../lib/desktop/codevalancheDesktopTrustAnchors.ts"

test("signed Codex installation retains its exact anchor and rejects altered compiled constants or expiry", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "manifest-install-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const resourcesPath = path.join(root, "resources"), stateRoot = path.join(root, "state"), workingRoot = path.join(root, "work")
  mkdirSync(path.join(resourcesPath, "runtime-packs"), { recursive: true })
  const keys = crypto.generateKeyPairSync("ed25519")
  // CV-020: a key file can only narrow the compiled anchors; the fixture key is named in code.
  t.after(overrideCodevalancheTrustAnchorsForTests({ harness: [keys.publicKey.export({ type: "spki", format: "pem" }).toString()] }))
  writeFileSync(path.join(resourcesPath, "runtime-packs", "codevalanche-harness-manifest-trusted-keys.json"), JSON.stringify({ schema: "codevalanche.harness-manifest.trusted-keys@1",
    keys: [{ id: "test-owner", role: "owner", publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString() }] }))
  const sha = (bytes: string | Buffer) => crypto.createHash("sha256").update(bytes).digest("hex")
  const archive = Buffer.from("verified npm archive fixture"), binary = "verified native fixture"
  const compiled = listCodevalancheRuntimePackSources()[0]!
  const descriptor = JSON.parse(readFileSync(path.join(process.cwd(), "desktop", "runtime-packs", compiled.descriptorFile), "utf8"))
  descriptor.engineVersion = "0.160.0"; descriptor.packRevision = 160
  descriptor.payload = [{ file: "bin/codex.exe", sizeBytes: Buffer.byteLength(binary), sha256: sha(binary) }]
  const descriptorText = JSON.stringify(descriptor)
  const pack = { cliVersion: "0.160.0", descriptor: descriptorText, descriptorSha256: sha(descriptorText), executableSha256: sha(binary),
    archive: { sizeBytes: archive.length, sha256: sha(archive), sha512: crypto.createHash("sha512").update(archive).digest("base64") },
    publisher: { version: "0.160.0-win32-x64", npmSignature: "YQ==", thumbprintSha256: "b".repeat(64) } }
  const source = resolveCodevalancheHarnessCodexPackSource(pack)!
  assert.ok(source)
  const envelope = (expiresAt = "2030-01-01T00:00:00Z") => {
    const bytes = JSON.stringify({ schema: "codevalanche.harness-manifest@1", revision: 2, generatedAt: "2026-10-08T00:00:00Z", expiresAt, channel: "recommended", npmPins: { schema: "codevalanche.cli-update.qualified-pins@1", generated: "fixture", packages: [] }, codexPack: pack })
    return { bytes, signature: crypto.sign(null, Buffer.from(`codevalanche.harness-manifest@1\n${bytes}`), keys.privateKey).toString("base64") }
  }
  let downloads = 0
  const readPublisherIdentity = () => ({ status: "valid", subjectSha256: source.publisher.kind === "authenticode+npm" ? source.publisher.subjectSha256 : null, thumbprintSha256: "b".repeat(64) })
  const dependencies = { verifyNpmSignature: () => true, readPublisherIdentity,
    downloadArchive: async (request: { destinationPath: string }) => { downloads++; writeFileSync(request.destinationPath, archive); return { kind: "published" as const, path: request.destinationPath, bytes: archive.length, sha256: sha(archive), resumed: false } },
    extractArchive: async (_archive: string, extractionRoot: string) => { const destination = path.join(extractionRoot, source.archive.payloadRoot, "bin", "codex.exe"); mkdirSync(path.dirname(destination), { recursive: true }); writeFileSync(destination, binary) },
  }
  const input = { source, descriptorText, stateRoot, workingRoot, resourcesPath, appVersion: "0.2.0", manifestEnvelope: envelope(), canary: async () => true }
  for (const mutated of [ { ...source, archive: { ...source.archive, payloadRoot: "../../escape" } },
    { ...source, publisher: { ...source.publisher, subjectSha256: "c".repeat(64) } },
    { ...source, publisher: { ...source.publisher, npmKeyId: "other-key" } } ]) {
    assert.equal((await installCodevalancheOnDemandRuntimePack({ ...input, source: mutated as typeof source }, dependencies)).ok, false)
  }
  assert.equal((await installCodevalancheOnDemandRuntimePack({ ...input, manifestEnvelope: envelope("2026-10-08T01:00:00Z") }, dependencies)).ok, false)
  assert.equal(downloads, 0)
  const result = await installCodevalancheOnDemandRuntimePack(input, dependencies)
  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) return
  assert.equal(readFileSync(`${result.payloadRoot}.manifest.json`, "utf8"), input.manifestEnvelope.bytes)
  assert.equal(readFileSync(`${result.payloadRoot}.manifest.json.sig`, "utf8"), input.manifestEnvelope.signature)
  assert.equal(existsSync(path.join(workingRoot, "runtime-pack-downloads", source.packId, source.archive.file)), false)
  assert.equal(resolveCodevalancheRuntimePackById(source.packId, { stateRoot, resourcesPath, readPublisherIdentity })?.entrypointPath, path.join(result.payloadRoot, "bin", "codex.exe"))
  // Going back is not a request anyone can make (owner, 11 Oct 2026: no revert
  // anywhere): the activation module has no revert door, and the verified pack
  // stays the active one. The rollback of a failed install stays inside it.
  assert.equal(Object.keys(runtimePackActivation).some(name => /^revert/u.test(name)), false)
  assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, source.packId)?.payloadRoot, result.payloadRoot)
})
