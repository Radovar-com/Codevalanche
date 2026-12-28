import assert from "node:assert/strict"
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os"
import path from "node:path"
import test from "node:test"
import "yaml";

import * as runtimePackRegistry from "../../lib/ai/runtimePackRegistry.ts"
import { overrideCodevalancheTrustAnchorsForTests } from "../../lib/desktop/codevalancheDesktopTrustAnchors.ts"
import { readCodevalancheRuntimePackDescriptor } from "../../lib/ai/runtimePackDescriptor.ts";
import { resolveCodevalancheDesktopCodexCliTrustedCliSha256 } from "../../tools/codex-pack/codevalancheDesktopCodexCliIdentity.ts";


/**
 * F8, WO-LOCAL-RUNTIME-BUS: the second engine is a data row. These tests
 * resolve packs BY OPERATION — no provider id, no model-picker dimension, no
 * name-keyed branch anywhere in the chain — and drive the real whisper pack
 * end to end on a real spoken WAV.
 */

const WHISPER_PAYLOAD = path.resolve(process.cwd(), "..", "tools", "whisper-v1.9.2-x64", "pack")

const {
  listCodevalancheRuntimePacks,
  resolveCodevalancheRuntimePackForOperation,
} = runtimePackRegistry

// RETIRED at the 2026-08-30 Electron deletion: the electron-builder configs are
// gone. The Tauri payload map (scripts/codevalanche-desktop-tauri-payload.mjs)
// ships runtime-pack METADATA only — pinned there and by the artifact verifier
// (scripts/verify-codevalanche-desktop-tauri-artifact.mjs), which refuses any
// packed Codex or llama payload bytes.

test("on-demand registry pins Codex and llama archive bytes plus publisher authority", () => {
  const listSources = (runtimePackRegistry as Record<string, unknown>).listCodevalancheRuntimePackSources
  assert.equal(typeof listSources, "function")
  if (typeof listSources !== "function") return
  const sources = listSources() as Array<Record<string, unknown>>
  assert.deepEqual(sources.map((entry) => entry.packId), ["codex-cli-win32-x64", "llama-cpp-vulkan-x64"])
  for (const source of sources) {
    const archive = source.archive as Record<string, unknown>
    assert.match(String(source.descriptorSha256), /^[a-f0-9]{64}$/u)
    assert.match(String(archive.url), /^https:\/\//u)
    assert.ok(Number.isSafeInteger(archive.sizeBytes) && Number(archive.sizeBytes) > 0)
    assert.match(String(archive.sha256), /^[a-f0-9]{64}$/u)
    assert.match(String(archive.sha512), /^[A-Za-z0-9+/]{86}==$/u)
    assert.equal(typeof source.publisher, "object")
  }
})

test("every on-demand source has a strict payload manifest before download", () => {
  const listSources = (runtimePackRegistry as Record<string, unknown>).listCodevalancheRuntimePackSources
  assert.equal(typeof listSources, "function")
  if (typeof listSources !== "function") return
  for (const source of listSources() as Array<{ packId: string; descriptorFile: string }>) {
    const descriptorPath = path.join(process.cwd(), "desktop", "runtime-packs", source.descriptorFile)
    assert.equal(existsSync(descriptorPath), true, `${source.packId} descriptor is absent`)
    const descriptor = readCodevalancheRuntimePackDescriptor(JSON.parse(readFileSync(descriptorPath, "utf8")))
    assert.ok(descriptor, `${source.packId} descriptor does not satisfy the strict reader`)
    assert.equal(descriptor.packId, source.packId)
    if (source.packId === "codex-cli-win32-x64") {
      const entrypoint = descriptor.payload.find((entry) => entry.file === descriptor.entrypoint)
      assert.equal(entrypoint?.sha256, resolveCodevalancheDesktopCodexCliTrustedCliSha256("win32", "x64"))
    }
  }
})

/**
 * A Codex bump moves six coupled values in this row by hand (descriptor file
 * and hash, archive name/url/digests, publisher version and npm signature).
 * Nothing checked them against EACH OTHER: a signature copied from the wrong
 * tarball, or a descriptor hash left at the previous release, would only fail
 * on a user's machine at install time. This pins the internal consistency the
 * installer relies on, with the registry's own pinned npm key.
 */
test("the pinned Codex source row is internally consistent and its npm signature verifies", () => {
  const source = runtimePackRegistry.listCodevalancheRuntimePackSources()
    .find((entry) => entry.packId === "codex-cli-win32-x64")
  assert.ok(source)
  assert.equal(source.publisher.kind, "authenticode+npm")
  if (source.publisher.kind !== "authenticode+npm") return
  const descriptorText = readFileSync(path.join(process.cwd(), "desktop", "runtime-packs", source.descriptorFile), "utf8")
    .replace(/\r\n/gu, "\n")
  assert.equal(createHash("sha256").update(descriptorText).digest("hex"), source.descriptorSha256)
  const descriptor = JSON.parse(descriptorText) as { engineVersion: string }
  const platformVersion = `${descriptor.engineVersion}-win32-x64`
  assert.equal(source.publisher.version, platformVersion)
  assert.equal(source.descriptorFile, `codex-cli-${platformVersion}.codevalanche-runtime-pack.json`)
  assert.equal(source.archive.file, `openai-codex-${platformVersion}.tgz`)
  assert.equal(source.archive.url, `https://registry.npmjs.org/@openai/codex/-/codex-${platformVersion}.tgz`)
  const registryKey = createPublicKey({ key: Buffer.from(source.publisher.npmPublicKeySpki, "base64"), format: "der", type: "spki" })
  assert.equal(
    verify(
      "sha256",
      Buffer.from(`${source.publisher.package}@${source.publisher.version}:sha512-${source.archive.sha512}`),
      registryKey,
      Buffer.from(source.publisher.npmSignature, "base64"),
    ),
    true,
    "the pinned npm signature does not sign this row's package, version and sha512",
  )
})

test("inactive on-demand packs stay unavailable without a download fallback", () => {
  const resolveById = (runtimePackRegistry as Record<string, unknown>).resolveCodevalancheRuntimePackById
  assert.equal(typeof resolveById, "function")
  if (typeof resolveById !== "function") return
  assert.equal(resolveById("codex-cli-win32-x64", { stateRoot: path.join(process.cwd(), "scratchpad", "absent-pack-state") }), null)
  assert.equal(resolveById("llama-cpp-vulkan-x64", { stateRoot: path.join(process.cwd(), "scratchpad", "absent-pack-state") }), null)
})

test("a forged user-writable active pointer cannot authorize bytes outside the approved payload root", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-runtime-pack-forged-pointer-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const stateRoot = path.join(root, "state")
  const forgedPayloadRoot = path.join(root, "attacker-controlled")
  const forgedEntrypoint = path.join(forgedPayloadRoot, "bin", "codex.exe")
  mkdirSync(path.dirname(forgedEntrypoint), { recursive: true })
  writeFileSync(forgedEntrypoint, "arbitrary executable bytes")
  const descriptor = {
    format: "codevalanche-runtime-pack/v1",
    packId: "codex-cli-win32-x64",
    engine: "forged Codex",
    engineVersion: "999.0.0",
    packRevision: 1,
    os: ["windows"], arch: ["x64"], accelerators: ["cpu"],
    artifactFormats: ["native-cli"], operations: ["codex"], protocolVersions: [1],
    entrypoint: "bin/codex.exe",
    payload: [{
      file: "bin/codex.exe",
      sizeBytes: Buffer.byteLength("arbitrary executable bytes"),
      sha256: createHash("sha256").update("arbitrary executable bytes").digest("hex"),
    }],
  }
  mkdirSync(path.join(stateRoot, "runtime-packs"), { recursive: true })
  writeFileSync(path.join(stateRoot, "runtime-packs", "active-codex-cli-win32-x64.json"), JSON.stringify({
    format: "codevalanche-runtime-pack-activation/v1",
    packId: descriptor.packId,
    packRevision: descriptor.packRevision,
    descriptorSha256: createHash("sha256").update(JSON.stringify(descriptor)).digest("hex"),
    payloadRoot: forgedPayloadRoot,
    activatedAt: "2026-08-29T00:00:00.000Z",
    descriptor,
  }))

  assert.equal(runtimePackRegistry.resolveCodevalancheRuntimePackById(descriptor.packId, { stateRoot }), null)
})

test("active resolution re-verifies the packaged signature and every approved payload member", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-runtime-pack-resolution-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const runtimePacksRoot = path.join(root, "resources", "runtime-packs")
  const stateRoot = path.join(root, "state")
  const payloadRoot = path.join(stateRoot, "runtime-packs", "payloads", "fixture-pack-r1")
  const entrypointPath = path.join(payloadRoot, "server.exe")
  const helperPath = path.join(payloadRoot, "helper.dll")
  mkdirSync(runtimePacksRoot, { recursive: true })
  mkdirSync(payloadRoot, { recursive: true })
  writeFileSync(entrypointPath, "signed server")
  writeFileSync(helperPath, "signed helper")
  const descriptor = {
    format: "codevalanche-runtime-pack/v1",
    packId: "fixture-pack",
    engine: "fixture",
    engineVersion: "1.0.0",
    packRevision: 1,
    os: ["windows"], arch: ["x64"], accelerators: ["cpu"],
    artifactFormats: ["gguf"], operations: ["chat"], protocolVersions: [1],
    entrypoint: "server.exe",
    payload: [
      { file: "server.exe", sizeBytes: 13, sha256: createHash("sha256").update("signed server").digest("hex") },
      { file: "helper.dll", sizeBytes: 13, sha256: createHash("sha256").update("signed helper").digest("hex") },
    ],
  }
  const descriptorText = `${JSON.stringify(descriptor, null, 2)}\n`
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  // CV-020: the pack signing key is compiled in; this fixture signs with its own key, so it names that key as the anchor.
  t.after(overrideCodevalancheTrustAnchorsForTests({ pack: publicKey.export({ type: "spki", format: "pem" }).toString() }))
  const descriptorFile = "fixture-pack.codevalanche-runtime-pack.json"
  const signatureFile = `${descriptorFile}.sig`
  writeFileSync(path.join(runtimePacksRoot, descriptorFile), descriptorText)
  writeFileSync(path.join(runtimePacksRoot, signatureFile), sign(null, Buffer.from(descriptorText), privateKey).toString("base64"))
  writeFileSync(
    path.join(runtimePacksRoot, "codevalanche-pack-signing-public.pem"),
    publicKey.export({ type: "spki", format: "pem" }),
  )
  mkdirSync(path.join(stateRoot, "runtime-packs"), { recursive: true })
  writeFileSync(path.join(stateRoot, "runtime-packs", "active-fixture-pack.json"), JSON.stringify({
    format: "codevalanche-runtime-pack-activation/v1",
    packId: descriptor.packId,
    packRevision: descriptor.packRevision,
    descriptorSha256: createHash("sha256").update(JSON.stringify(descriptor)).digest("hex"),
    payloadRoot,
    activatedAt: "2026-08-29T00:00:00.000Z",
    descriptor,
  }))
  const source = {
    format: "codevalanche-runtime-pack-source/v1",
    packId: descriptor.packId,
    descriptorFile,
    descriptorSha256: createHash("sha256").update(descriptorText).digest("hex"),
    archive: {
      file: "fixture.zip", format: "zip", payloadRoot: "", url: "https://example.invalid/fixture.zip",
      sizeBytes: 1, sha256: "a".repeat(64), sha512: `${"A".repeat(86)}==`,
    },
    publisher: {
      kind: "codevalanche-ed25519+github",
      repository: "ggml-org/llama.cpp",
      tag: "b10453",
      commit: "fixture",
      signatureFile,
    },
  } as const

  const resolved = runtimePackRegistry.resolveVerifiedCodevalancheRuntimePackSource(source, { stateRoot, runtimePacksRoot })
  assert.equal(resolved?.entrypointPath, entrypointPath)

  writeFileSync(helperPath, "tampered bytes")
  assert.equal(runtimePackRegistry.resolveVerifiedCodevalancheRuntimePackSource(source, { stateRoot, runtimePacksRoot }), null)
})

test("runtime-pack discovery uses the staged Codevalanche metadata suffix", () => {
  const source = readFileSync(path.join(process.cwd(), "lib", "ai", "runtimePackRegistry.ts"), "utf8")
  assert.match(source, /endsWith\("\.codevalanche-runtime-pack\.json"\)/u)
  assert.doesNotMatch(source, /endsWith\("\.creator-runtime-pack\.json"\)/u)
})

test("vendored registry retains whisper while llama requires explicit activation", (t) => {
  if (!existsSync(WHISPER_PAYLOAD)) {
    t.skip("whisper pack payload not vendored on this machine")
    return
  }
  const packs = listCodevalancheRuntimePacks()
  assert.deepEqual(
    packs.map((pack) => pack.descriptor.packId),
    ["whisper-cpp-x64"],
    "the base install cannot fall back to a checkout-vendored llama payload",
  )
  const chat = resolveCodevalancheRuntimePackForOperation("chat")
  const transcribe = resolveCodevalancheRuntimePackForOperation("transcribe")
  assert.equal(chat, null)
  assert.equal(transcribe?.descriptor.engine, "whisper.cpp")
  assert.ok(existsSync(transcribe!.entrypointPath))
})

test("a pack with a broken signature simply does not resolve — absent, never broken", (t) => {
  if (!existsSync(WHISPER_PAYLOAD)) {
    t.skip("whisper pack payload not vendored on this machine")
    return
  }
  const resolved = listCodevalancheRuntimePacks({
    // A foreign pinned key unsigns every committed descriptor at once.
    pinnedKeyPath: path.join(process.cwd(), "package.json"),
  })
  assert.deepEqual(resolved, [])
})
