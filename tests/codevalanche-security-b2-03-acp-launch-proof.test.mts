import "./_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { connectCodevalancheDesktopAcp } from "../lib/desktop/codevalancheDesktopAcpSetup.ts"
import { createCodevalancheDesktopAcpConnections } from "../lib/desktop/codevalancheDesktopAcpConnections.ts"

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dovezi-b2-03-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, file: path.join(root, "acp-connections.json"), store: createCodevalancheDesktopAcpConnections(root) }
}
const launch = { command: process.execPath, args: [] as string[], environment: {} as Record<string, string>, credentialConnectionId: null }
const report = { protocolVersion: 1 as const, agentInfo: null, agentCapabilities: {}, authMethods: [], observedAt: 1 }

test("B2-03 manual setup refuses credential flags and token-shaped argv before persistence or probing", async t => {
  const f = await fixture(t)
  let probes = 0
  for (const args of [["--api-key", "synthetic"], ["--token=synthetic"], ["--password", "synthetic"], ["--secret=synthetic"],
    ["sk-" + "x".repeat(24)], ["AIza" + "x".repeat(24)], ["ghp_" + "x".repeat(24)], ["github_pat_" + "x".repeat(24)],
    ["xai-" + "x".repeat(24)], ["--config={\"value\":\"sk-" + "x".repeat(24) + "\"}"]]) {
    await assert.rejects(connectCodevalancheDesktopAcp({ root: f.root, request: {
      kind: "manual", requestId: randomUUID(), agentId: "fixture", label: "Fixture", command: process.execPath, args, environment: {},
    } }, { probe: async () => { probes++; return report } }))
    assert.equal(probes, 0)
    assert.deepEqual(f.store.list(), [])
    assert.equal(existsSync(f.file), false)
  }
})

test("B2-03 stored launch updates reject credential argv and OPENAI_KEY without changing the file or revision", async t => {
  const f = await fixture(t)
  const row = f.store.create({ requestId: randomUUID(), agentId: "manual:fixture", label: "Fixture", registryRevision: null })
  const original = await readFile(f.file, "utf8")
  for (const candidate of [{ ...launch, args: ["--api-key=synthetic"] }, { ...launch, environment: { OPENAI_KEY: "synthetic" } }]) {
    assert.throws(() => f.store.update(row.connectionId, row.revision, { launch: candidate }), { name: "ZodError" })
    assert.equal(f.store.get(row.connectionId)?.revision, row.revision)
    assert.equal(await readFile(f.file, "utf8"), original)
  }
})

test("B2-03 Slack refresh and OAuth token-shaped arguments are refused at the persisted boundary", async t => {
  const f = await fixture(t)
  const row = f.store.create({ requestId: randomUUID(), agentId: "manual:fixture", label: "Fixture", registryRevision: null })
  for (const prefix of ["xoxe-", "xoxo-"]) {
    assert.throws(() => f.store.update(row.connectionId, row.revision, { launch: { ...launch, args: [prefix + "x".repeat(24)] } }), { name: "ZodError" })
    assert.equal(f.store.get(row.connectionId)?.revision, row.revision)
  }
})

test("B2-03 a legacy plaintext argument is refused on read before any process can use it", async t => {
  const f = await fixture(t)
  const row = f.store.create({ requestId: randomUUID(), agentId: "manual:fixture", label: "Fixture", registryRevision: null })
  f.store.update(row.connectionId, row.revision, { launch })
  const old = JSON.parse(await readFile(f.file, "utf8"))
  old.entries[0].launch.args = ["--token", "synthetic-old-value"]
  await writeFile(f.file, JSON.stringify(old))
  assert.throws(() => f.store.get(row.connectionId), { message: "acp_configuration_unavailable" })
})

test("B2-03 ordinary literal argv and credential-file flags keep their exact meaning", async t => {
  const f = await fixture(t)
  const row = f.store.create({ requestId: randomUUID(), agentId: "manual:fixture", label: "Fixture", registryRevision: null })
  const args = ["acp", "literal ; $(no-shell)", "--max-tokens=8192", "--tokenizer", "--token-count", "--secret-file", "--password-file",
    "--api-key-file", "sk-short", "desk-abcdefghijklmnop"]
  const saved = f.store.update(row.connectionId, row.revision, { launch: { ...launch, args, environment: { LANG: "en" } } })
  assert.deepEqual(saved.launch?.args, args)
  assert.deepEqual(saved.launch?.environment, { LANG: "en" })
})
