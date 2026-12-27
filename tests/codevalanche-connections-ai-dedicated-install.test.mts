import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { brotliCompressSync } from "node:zlib"
import * as tar from "tar"
const module = await import(new URL("../lib/desktop/codevalancheDedicatedAgentInstall.ts", import.meta.url).href).catch(error => {
  if (error.code === "ERR_MODULE_NOT_FOUND") return null
  throw error
})
await mkdir(".dev-profile", { recursive: true })
const bytes = Buffer.from("official-synthetic-test-artifact")
const artifact = { agentId: "grok-build", version: "1.0.62", source: "https://registry.npmjs.org/official-test-artifact.tgz",
  publisherManifest: "https://registry.npmjs.org/official-test-artifact/1.0.62", format: "file" as const, command: "bin/agent.exe", args: ["agent", "stdio"],
  checksum: { algorithm: "sha512" as const, hex: createHash("sha512").update(bytes).digest("hex") } }

test("official dedicated artifacts verify the publisher's exact checksum before staging executable bytes, retaining provenance", async () => {
  assert.ok(module, "dedicated official artifacts need checksum verification without running vendor installers")
  const root = await mkdtemp(path.resolve(".dev-profile", "dedicated-install-test-"))
  const fetchImpl = async () => new Response(bytes)
  const first = await module.installCodevalancheDedicatedAgentArtifact({ root, artifact, fetchImpl })
  const second = await module.installCodevalancheDedicatedAgentArtifact({ root, artifact, fetchImpl })
  assert.notEqual(first.root, second.root, "a newer installation cannot overwrite an earlier process's bytes")
  assert.deepEqual(await readFile(first.command), bytes)
  assert.equal(first.integrity, "verified_publisher_checksum")
  assert.equal(first.checksum.algorithm, "sha512"); assert.equal(first.checksum.hex, artifact.checksum.hex)
  const receipt = JSON.parse(await readFile(path.join(first.root, "installation.json"), "utf8"))
  assert.equal(receipt.source, artifact.source); assert.equal(receipt.publisherManifest, artifact.publisherManifest)
  assert.equal(receipt.executableSha256, createHash("sha256").update(bytes).digest("hex"))
  assert.deepEqual(first.args, artifact.args)
})

test("missing or malformed publisher checksums and unsafe paths are rejected before download", async () => {
  assert.ok(module)
  const root = path.resolve(".dev-profile", "dedicated-install-rejected")
  let called = false
  const fetchImpl = async () => { called = true; return new Response(bytes) }
  for (const change of [{ checksum: null }, { checksum: { algorithm: "sha256", hex: "local-hash-is-not-publisher-proof" } },
    { command: "../outside.exe" }, { source: "http://example.com/agent.exe" }, { publisherManifest: "file:///foreign" }]) {
    await assert.rejects(() => module.installCodevalancheDedicatedAgentArtifact({ root, artifact: { ...artifact, ...change }, fetchImpl }))
  }
  assert.equal(called, false)
})

test("digest mismatch and oversized artifact responses fail without a runnable installation", async () => {
  assert.ok(module)
  const root = await mkdtemp(path.resolve(".dev-profile", "dedicated-install-fail-test-"))
  await assert.rejects(() => module.installCodevalancheDedicatedAgentArtifact({ root, artifact, fetchImpl: async () => new Response("other-bytes") }), { message: "dedicated_agent_integrity_mismatch" })
  await assert.rejects(() => module.installCodevalancheDedicatedAgentArtifact({ root, artifact, fetchImpl: async () => new Response(bytes, { headers: { "content-length": String(1024 * 1024 * 1024) } }) }), { message: "dedicated_agent_download_too_large" })
})

test("the official Grok platform package is decompressed without executing its postinstall or bootstrap", async () => {
  assert.ok(module)
  const fixture = await mkdtemp(path.resolve(".dev-profile", "dedicated-brotli-test-"))
  await mkdir(path.join(fixture, "package", "bin"), { recursive: true })
  await writeFile(path.join(fixture, "package", "bin", "grok.exe.br"), brotliCompressSync(bytes))
  const file = path.join(fixture, "package.tgz")
  await tar.c({ file, cwd: fixture, gzip: true }, ["package"])
  const archive = await readFile(file)
  const pin = { ...artifact, format: "tar" as const, command: "package/bin/grok.exe", compressedCommand: "package/bin/grok.exe.br",
    checksum: { algorithm: "sha512" as const, hex: createHash("sha512").update(archive).digest("hex") } }
  const installed = await module.installCodevalancheDedicatedAgentArtifact({ root: path.join(fixture, "installs"), artifact: pin, fetchImpl: async () => new Response(archive) })
  assert.deepEqual(await readFile(installed.command), bytes)
  assert.equal(installed.compressedCommand, pin.compressedCommand)
  await assert.rejects(() => module.installCodevalancheDedicatedAgentArtifact({ root: path.join(fixture, "rejected"), artifact: { ...pin, compressedCommand: "../foreign.br" }, fetchImpl: async () => { throw Error("must not download") } }), { message: "dedicated_agent_artifact_invalid" })
})

test("dedicated setup and runtime recheck the exact owned executable instead of trusting a saved installation label", async () => {
  assert.ok(module)
  assert.equal(typeof module.assertCodevalancheDedicatedAgentExecutable, "function")
  const profile = await mkdtemp(path.resolve(".dev-profile", "dedicated-executable-test-"))
  const installation = await module.installCodevalancheDedicatedAgentArtifact({ root: path.join(profile, "acp-installs"), artifact, fetchImpl: async () => new Response(bytes) })
  await module.assertCodevalancheDedicatedAgentExecutable({ profileRoot: profile, command: installation.command, installation })
  await assert.rejects(() => module.assertCodevalancheDedicatedAgentExecutable({ profileRoot: profile, command: process.execPath, installation }), { message: "acp_installation_changed" })
  await writeFile(installation.command, "replaced-bytes")
  await assert.rejects(() => module.assertCodevalancheDedicatedAgentExecutable({ profileRoot: profile, command: installation.command, installation }), { message: "acp_installation_changed" })
})
