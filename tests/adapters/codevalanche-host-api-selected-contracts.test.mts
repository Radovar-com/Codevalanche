import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import { readFileSync, mkdtempSync, rmSync, writeFileSync, statSync, readdirSync } from "node:fs"
import os from "node:os"
import { pathToFileURL } from "node:url"
import { spawnSync } from "node:child_process"
import {
  buildHostApiContractArtifacts, canonicalJson, checkHostApiContracts, inspectValidatorClosure,
  verifyExport, VALIDATOR_GLOBALS,
} from "../../scripts/contracts/generate-host-api-contracts.mjs"
import { resolveCodevalancheCargoOutputDirectory } from "../../scripts/codevalanche-desktop-cargo-target.mjs"
import { SELECTED_OPERATIONS_PROFILE as PROFILE } from "../../scripts/contracts/host-api-selected-profile.mjs"

import {
  CodevalancheKernelRequestError,
  connectCodevalancheKernelHost,
  type CodevalancheKernelRequest,
} from "../../lib/desktop/codevalancheNativeKernelClient.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const HOST = path.join(resolveCodevalancheCargoOutputDirectory({ workspaceRoot: path.join(ROOT, "desktop/native/rust") }),
  process.platform === "win32" ? "codevalanche-native-host.exe" : "codevalanche-native-host")
const DIR = path.join(ROOT, "lib/generated/contracts/host-api-selected")
const exported = readFileSync(path.join(DIR, PROFILE.files.schema), "utf8")
const contracts = await import(pathToFileURL(path.join(DIR, PROFILE.files.types)).href)
const validators = await import(pathToFileURL(path.join(DIR, PROFILE.files.validators)).href)
const fixture = JSON.parse(readFileSync(path.join(ROOT, "tests/fixtures/contracts/host-api-selected-compat.json"), "utf8"))

test("selected generated artifacts reproduce exactly and detect manual or Serde drift without writing", (t) => {
  const first = buildHostApiContractArtifacts(exported, PROFILE)
  assert.deepEqual([...first], [...buildHostApiContractArtifacts(exported, PROFILE)])
  for (const [file, text] of first) assert.equal(readFileSync(path.join(DIR, file), "utf8"), text, file)
  const scratch = mkdtempSync(path.join(os.tmpdir(), "s4-drift-"))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  for (const [file, text] of first) writeFileSync(path.join(scratch, file), text)
  writeFileSync(path.join(scratch, PROFILE.files.types), first.get(PROFILE.files.types)! + "// manually edited\n")
  const before = readdirSync(scratch).map((file) => [file, statSync(path.join(scratch, file)).mtimeMs])
  assert.equal(checkHostApiContracts({ dir: scratch, exportText: exported, profile: PROFILE }).ok, false)
  assert.deepEqual(readdirSync(scratch).map((file) => [file, statSync(path.join(scratch, file)).mtimeMs]), before)
  const changed = JSON.parse(exported)
  changed.definitions.HostApiTextApplyEditsRequest.properties.futureField = { type: "boolean" }
  assert.equal(checkHostApiContracts({ dir: DIR, exportText: canonicalJson(changed), profile: PROFILE }).ok, false)
})

test("selected module-local names are emitted without export and every other root reader stays exported", () => {
  const types = readFileSync(path.join(DIR, PROFILE.files.types), "utf8")
  assert.ok(PROFILE.moduleLocal.length > 0)
  for (const name of PROFILE.moduleLocal) {
    assert.match(types, new RegExp(`^(?:type|function) ${name}\\b`, "m"), name)
    assert.equal(name in contracts, false, name)
  }
  for (const root of Object.keys(PROFILE.roots)) {
    if (!PROFILE.moduleLocal.includes(`read${root}`)) assert.equal(typeof contracts[`read${root}`], "function", root)
  }
})

test("selected fixture verdicts agree with the generated reader and preserve the validated object", () => {
  assert.ok(fixture.cases.length >= 60)
  const metadata = JSON.parse(exported)["x-codevalanche-export"].roots
  for (const entry of fixture.cases) {
    const tag = entry.direction === "request" ? "type" : "result"
    const root = Object.keys(metadata).find((name) => metadata[name].value === entry.json[tag])!
    // A module-local reader is not reachable from here; its validator gives the same verdict.
    const reader = contracts[`read${root}`]
    const accepted = reader ? reader(entry.json).ok : validators[PROFILE.roots[root]](entry.json) === true
    assert.equal(accepted ? "accept" : "reject", entry.channel, entry.id)
    if (reader && accepted) assert.equal(reader(entry.json).value, entry.json, entry.id)
    if (entry.serde !== entry.channel) assert.equal(entry.channelOnlyReason, "js-safe-integer", entry.id)
  }
})

test("selected validators are portable and refuse nonfinite integers before JSON rewriting", () => {
  const closure = inspectValidatorClosure(readFileSync(path.join(DIR, PROFILE.files.validators), "utf8"))
  assert.deepEqual(closure.imports, [])
  assert.deepEqual(closure.forbidden, [])
  assert.ok(closure.free.every((name: string) => VALIDATOR_GLOBALS.includes(name)))
  for (const value of [Infinity, -Infinity, Number.NaN, 2 ** 53, -(2 ** 53), 1.5, "1"]) {
    assert.equal(contracts.readHostApiFsLockHeartbeatRequest({ type: "fsLockHeartbeat", leaseId: "x", nowMs: value }).ok, false)
  }
  const request = { type: "fsWriteAtomic", path: "p", content: "😀", encoding: "utf8" }
  assert.equal(contracts.readHostApiFsWriteAtomicRequest(request).ok, true)
  assert.equal("retainStaging" in request, false)
  assert.equal(verifyExport(exported, PROFILE).integerBounds.some((bound: any) => bound.format === "int64" && bound.minimum === -Number.MAX_SAFE_INTEGER), true)
  assert.throws(() => verifyExport(exported), /no HostApiTextSearchRequest/u)
  const pilot = JSON.parse(readFileSync(path.join(ROOT, "lib/generated/contracts/host-api/text-search.schema.json"), "utf8"))
  pilot.definitions.WireMatch.properties.line.format = "int64"
  assert.throws(() => verifyExport(canonicalJson(pilot)), /unknown format "int64"/u)
  const extraRoot = JSON.parse(exported)
  extraRoot["x-codevalanche-export"].roots.UnknownRoot = extraRoot["x-codevalanche-export"].roots.HostApiFsLockReleaseRequest
  assert.throws(() => verifyExport(canonicalJson(extraRoot), PROFILE), /roots differ/u)
  const opaque = JSON.parse(exported)
  opaque.definitions.HostApiTextApplyEditsRequest.properties.edits = {}
  assert.throws(() => buildHostApiContractArtifacts(canonicalJson(opaque), PROFILE), /opaque/u)
})

test("selected --check exports the Serde owner offline and leaves committed artifact bytes untouched", () => {
  const before = readdirSync(DIR).map((file) => [file, statSync(path.join(DIR, file)).mtimeMs, readFileSync(path.join(DIR, file), "utf8")])
  const result = spawnSync(process.execPath, ["scripts/contracts/generate-host-api-contracts.mjs", "--check", "--profile", PROFILE.name, "--dir", DIR], { cwd: ROOT, encoding: "utf8", windowsHide: true, timeout: 540_000 })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(readdirSync(DIR).map((file) => [file, statSync(path.join(DIR, file)).mtimeMs, readFileSync(path.join(DIR, file), "utf8")]), before)
})

test("selected Serde request contracts refuse unsafe edits before allocating a native wire id", async () => {
  const session = await connectCodevalancheKernelHost({
    executablePath: HOST, clientName: "selected-contract-test", capabilities: ["text_compute"],
    args: ["--kernel"], handshakeTimeoutMs: 20_000,
  })
  try {
    for (const offset of [Infinity, Number.NaN, 2 ** 53, -1, 1.5]) {
      await assert.rejects(session.request({ type: "textApplyEdits", subject: "😀a", edits: [
        { start: offset, end: 5, expected: "a", replacement: "b" },
      ] } as CodevalancheKernelRequest), (error: unknown) => {
        assert.ok(error instanceof CodevalancheKernelRequestError)
        assert.equal(error.wire.code, "malformed_payload")
        assert.match(error.wire.detail, /^textApplyEdits: \//u)
        return true
      })
    }
    const reply = await session.request({ type: "textApplyEdits", subject: "😀a", edits: [
      { start: 4, end: 5, expected: "a", replacement: "Ș" },
    ] })
    assert.equal(reply.id, 1)
    assert.equal(reply.result, "replaced")
    assert.equal(reply.text, "😀Ș")
  } finally {
    session.kill()
    await session.exited
  }
})

test("all selected request branches validate before native registration and current native replies keep their wire units", async (t) => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "s4-native-"))
  const session = await connectCodevalancheKernelHost({
    executablePath: HOST, clientName: "selected-native-test", capabilities: ["text_compute", "index_read", "workspace_write"],
    args: ["--kernel"], handshakeTimeoutMs: 20_000,
  })
  t.after(async () => { session.kill(); await session.exited; rmSync(scratch, { recursive: true, force: true }) })
  const requests = [
    { type: "textApplyEdits", subject: "a", edits: [{ start: 0, end: 1, expected: "a", replacement: "b", extra: true }] },
    { type: "indexGrep", root: scratch, needle: { kind: "literal", text: "a" }, maxMatches: Infinity },
    { type: "workspaceRecover", root: scratch, stateDir: scratch, nowMs: Infinity },
    { type: "fsBorrowCommit", operationId: 1, requestSha256: "x" },
    { type: "fsWriteAtomic", path: path.join(scratch, "never-written"), content: "a", encoding: "utf8", retainStaging: null },
    { type: "fsSweepAtomicTemps", root: scratch, staleBeforeMs: Infinity },
    { type: "fsLockTryAcquire", path: scratch, staleMs: -1, nowMs: 0 },
    { type: "fsLockHeartbeat", leaseId: "x", nowMs: Infinity },
    { type: "fsLockRelease", leaseId: 1 },
  ]
  for (const request of requests) {
    await assert.rejects(session.request(request as CodevalancheKernelRequest), (error: unknown) => {
      assert.ok(error instanceof CodevalancheKernelRequestError)
      assert.equal(error.wire.code, "malformed_payload")
      assert.ok(error.wire.detail.startsWith(`${request.type}: /`), error.wire.detail)
      return true
    })
  }
  const written = await session.request({ type: "fsWriteAtomic", path: path.join(scratch, "unicode.txt"), content: "😀Ș", encoding: "utf8" })
  assert.equal(written.id, 1)
  assert.equal(contracts.readHostApiAtomicWrittenResponse(written).ok, true)
  assert.equal(written.bytes, 6)
  assert.equal(readFileSync(path.join(scratch, "unicode.txt"), "utf8"), "😀Ș")
  const grep = await session.request({ type: "indexGrep", root: scratch, needle: { kind: "literal", text: "Ș" }, maxMatches: null, maxMatchesPerFile: null })
  const found = contracts.readHostApiFileMatchesResponse(grep)
  assert.equal(found.ok, true)
  assert.deepEqual(found.value.files[0].matches.map((match: any) => [match.start, match.end, match.utf16Start, match.utf16End]), [[4, 6, 2, 3]])
  const acquired = await session.request({ type: "fsLockTryAcquire", path: path.join(scratch, "probe.lock"), staleMs: 30_000, nowMs: Date.now() })
  assert.equal(contracts.readHostApiLockAcquiredResponse(acquired).ok, true)
  const leaseId = acquired.leaseId as string
  const heartbeat = await session.request({ type: "fsLockHeartbeat", leaseId, nowMs: Date.now() })
  assert.equal(contracts.readHostApiLockHeartbeatResponse(heartbeat).ok, true)
  const released = await session.request({ type: "fsLockRelease", leaseId })
  assert.equal(contracts.readHostApiLockReleasedResponse(released).ok, true)
  const swept = await session.request({ type: "fsSweepAtomicTemps", root: scratch, staleBeforeMs: Date.now() })
  assert.equal(contracts.readHostApiAtomicTempsSweptResponse(swept).ok, true)
})

test("selected shape validation keeps the existing capability refusal authoritative", async (t) => {
  const session = await connectCodevalancheKernelHost({ executablePath: HOST, clientName: "selected-authority-test", capabilities: ["text_compute"], args: ["--kernel"] })
  t.after(async () => { session.kill(); await session.exited })
  for (const request of [
    { type: "fsWriteAtomic", path: 1, content: "a", encoding: "utf8" },
    { type: "indexGrep", root: 1, needle: { kind: "literal", text: "a" }, maxMatches: Infinity },
  ]) {
    await assert.rejects(session.request(request as CodevalancheKernelRequest), (error: unknown) => error instanceof CodevalancheKernelRequestError && error.wire.code === "capability_not_granted")
  }
  const valid = await session.request({ type: "textApplyEdits", subject: "a", edits: [] })
  assert.equal(valid.id, 1)
})
