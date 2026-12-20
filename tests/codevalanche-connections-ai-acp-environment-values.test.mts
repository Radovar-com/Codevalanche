import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import test from "node:test"
import { CodevalancheAcpLaunchArgumentsSchema, CodevalancheAcpLaunchEnvironmentSchema } from "../lib/desktop/codevalancheAcpLaunchInputs.ts"

// Generated false credential only. Assertions log booleans, never its bytes.
const recognizableFalseCredential = ["sk", "FAKE", "SOLENV", randomBytes(24).toString("hex")].join("-")

test("environment control: an ordinary literal remains configurable", () => {
  assert.equal(CodevalancheAcpLaunchEnvironmentSchema.safeParse({ FOO: "ordinary literal" }).success, true)
})

test("environment control: a credential-shaped name is rejected", () => {
  assert.equal(CodevalancheAcpLaunchEnvironmentSchema.safeParse({ OPENAI_API_KEY: recognizableFalseCredential }).success, false)
})

test("argv control: the same recognizable false credential is rejected as a launch argument", () => {
  assert.equal(CodevalancheAcpLaunchArgumentsSchema.safeParse([recognizableFalseCredential]).success, false)
})

test("environment: a recognizable credential value is rejected under an ordinary name", () => {
  assert.equal(CodevalancheAcpLaunchEnvironmentSchema.safeParse({ FOO: recognizableFalseCredential }).success, false,
    "public literal launch environment must not accept recognizable credential bytes")
})

test("new ACP literal launch fields reject another provider from the shared list", () => {
  const credential = ["gs", "k_"].join("") + "A5".repeat(20)
  assert.equal(CodevalancheAcpLaunchArgumentsSchema.safeParse([credential]).success, false, "argv")
  assert.equal(CodevalancheAcpLaunchEnvironmentSchema.safeParse({ FOO: credential }).success, false, "environment")
})

test("a connection saved by an older version with such a value stays readable", async t => {
  const { mkdtemp, rm } = await import("node:fs/promises")
  const os = await import("node:os"), path = await import("node:path")
  const { createCodevalancheDesktopAcpConnections } = await import("../lib/desktop/codevalancheDesktopAcpConnections.ts")
  const root = await mkdtemp(path.join(os.tmpdir(), "cv-acp-env-legacy-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createCodevalancheDesktopAcpConnections(root)
  const row = store.create({ requestId: crypto.randomUUID(), agentId: "manual:legacy-agent", label: "Legacy", registryRevision: null })
  store.update(row.connectionId, row.revision, { state: "initialized",
    launch: { command: process.execPath, args: [], environment: { FOO: recognizableFalseCredential }, credentialConnectionId: null } })
  assert.equal(store.list().length, 1, "the stored row must not make the whole ACP store unreadable")
})
