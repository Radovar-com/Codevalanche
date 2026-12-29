import assert from "node:assert/strict"
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createHash } from "node:crypto"
import test from "node:test"
import ts from "typescript"
import Ajv from "ajv"
import * as validators from "../generated/companionValidators.js"
import { buildCompanionArtifacts, writeOrCheckCompanionArtifacts } from "../../../scripts/generate-companion-contracts.mjs"

const root = fileURLToPath(new URL("../../..", import.meta.url))
const producerCommit = "540b077c1b56abb9fd55bb1187d50321d75e7593" // the producer fixture below was taken from this commit
const scratch = mkdtempSync(path.join(tmpdir(), "companion-s1-p3-"))
test.after(() => rmSync(scratch, { recursive: true, force: true }))
// Load the actual announced TS producer/readers with their real portable dependencies.
const relative = "lib/agent/codevalancheAgentRunEventsPage.ts"
// The public repository has no private history: the producer as it was at that commit ships as a fixture.
const legacy = name => readFileSync(new URL(`./fixtures/legacy/${name}`, import.meta.url), "utf8")
const source = legacy("codevalancheAgentRunEventsPage.540b077c.ts.txt")
const emitted = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  .replace(/from "\.\/([^"]+)"/g, (_, dependency) => `from ${JSON.stringify(pathToFileURL(path.join(root, "lib/agent", dependency)).href)}`)
const producerFile = path.join(scratch, "producer.mjs")
writeFileSync(producerFile, emitted)
const producer = await import(pathToFileURL(producerFile))
// The producer asks whether its journal is whole. These fixture events are; the engine that checks journals is Rust now.
const journalCheckFile = path.join(scratch, "journal-check.mjs")
writeFileSync(journalCheckFile, "export const validateCodevalancheAgentEventLog = () => ({ ok: true, errors: [] })\n")
const detailSource = legacy("_runEventDetail.540b077c.ts.txt")
const detailEmitted = ts.transpileModule(detailSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  .replace(/from "[^"]*codevalancheAgentPlatformKernel\.ts"/g, `from ${JSON.stringify(pathToFileURL(journalCheckFile).href)}`)
  .replace(/from "[^"]*codevalancheAgentRunEventsPage\.ts"/g, `from ${JSON.stringify(pathToFileURL(producerFile).href)}`)
const detailProducerFile = path.join(scratch, "detail-producer.mjs")
writeFileSync(detailProducerFile, detailEmitted)
const detailProducer = await import(pathToFileURL(detailProducerFile))
const event = (seq, text) => ({ v: 1, runId: "run_fixture", seq, ts: "2026-10-09T00:00:00Z", kind: seq === 1 ? "run.started" : "provider.future", payloadV: 1, payload: { text } })
const events = [event(1, "exact provider words Ω🧊\n"), event(2, "日".repeat(100000)), event(3, "done")]
const built = producer.buildCodevalancheAgentRunEventsPage({ runId: "run_fixture", events, afterSeq: 0, pageSize: 128 })
assert.equal(built.ok, true)
const page = built.page
const bytes = Buffer.from(JSON.stringify(events[1]), "utf8")
const detail = { v: 1, ref: page.gap.ref, offset: 0, nextOffset: 123, totalBytes: bytes.length, complete: false,
  sha256: createHash("sha256").update(bytes).digest("hex"), encoding: "base64", chunk: bytes.subarray(0, 123).toString("base64") }

test("S1 P3 actual TS producer page and nested API envelopes match canonical guards", () => {
  assert.equal(producer.readCodevalancheAgentRunEventsPage(page, { runId: "run_fixture", afterSeq: 0, pageSize: 128 }).ok, true)
  assert.equal(validators.validateCompanionEventsPage(page), true)
  assert.equal(validators.validateCompanionEventsPageResponse({ requestId: "fixture", ok: true, runId: "run_fixture", page }), true)
  assert.equal(validators.validateCompanionEventsReceiveResponse({ requestId: "fixture", ok: true, page }), true)
  const head = producer.buildCodevalancheAgentRunEventsPage({ runId: "run_fixture", events, afterSeq: 2, pageSize: 128 }).page
  assert.equal(validators.validateCompanionEventsPage(head), true)
  assert.equal(validators.validateCompanionEventsPageResponse({ ok: true, page: head, state: { status: "finished" } }), true)
})

test("S1 P3 base64 detail wire fixture conforms to the actual shared TS reader", () => {
  assert.equal(producer.readCodevalancheAgentRunEventDetailChunk(detail, { gap: page.gap, offset: 0 }).ok, true)
  assert.equal(validators.validateCompanionEventDetail(detail), true)
  assert.equal(validators.validateCompanionEventDetailResponse({ requestId: "fixture", ok: true, runId: "run_fixture", detail }), true)
  assert.equal(validators.validateCompanionEventDetail({ ...detail, ref: { ...detail.ref, journalLogId: "journal_fixture" } }), true)
  const actual = detailProducer.answerCodevalancheDesktopAgentEventDetail({ requestId: "fixture", runId: "run_fixture", events, seq: 2, offset: 0, journalLogId: null })
  assert.equal(actual.status, 200, JSON.stringify(actual.body))
  assert.equal(validators.validateCompanionEventDetailResponse(actual.body), true)
  assert.equal(producer.readCodevalancheAgentRunEventDetailChunk(actual.body.detail, { gap: page.gap, offset: 0 }).ok, true)
  const last = detailProducer.answerCodevalancheDesktopAgentEventDetail({ requestId: "fixture", runId: "run_fixture", events, seq: 2, offset: actual.body.detail.nextOffset, journalLogId: null })
  assert.equal(last.status, 200)
  assert.equal(last.body.detail.complete, true)
  assert.equal(validators.validateCompanionEventDetailResponse(last.body), true)
  assert.equal(producer.readCodevalancheAgentRunEventDetailChunk(last.body.detail, { gap: page.gap, offset: actual.body.detail.nextOffset, sha256: actual.body.detail.sha256 }).ok, true)
})

test("S1 P3 guards refuse malformed shapes while sequence and byte semantics remain reader owned", () => {
  for (const field of ["v", "afterSeq", "nextAfterSeq", "headSeq", "complete", "events"]) {
    const missing = { ...page }; delete missing[field]
    assert.equal(validators.validateCompanionEventsPage(missing), false, field)
  }
  for (const patch of [{ v: 2 }, { afterSeq: -1 }, { nextAfterSeq: 1.5 }, { headSeq: Number.MAX_SAFE_INTEGER + 1 }, { complete: "true" }, { events: Array(129).fill(events[0]) },
    { gap: { reason: "detail_required", runId: "r", seq: 2 } }, { gap: { ...page.gap, bytes: 0 } }, { gap: { ...page.gap, ref: { ...page.gap.ref, seq: 0 } } },
    { gap: { ...page.gap, ref: { ...page.gap.ref, journalLogId: "bad\nidentity" } } }, { gap: { ...page.gap, ref: { ...page.gap.ref, extra: true } } }]) {
    assert.equal(validators.validateCompanionEventsPage({ ...page, ...patch }), false)
  }
  for (const field of Object.keys(detail)) {
    const missing = { ...detail }; delete missing[field]
    assert.equal(validators.validateCompanionEventDetail(missing), false, field)
  }
  for (const patch of [{ v: 2 }, { offset: -1 }, { totalBytes: 0 }, { sha256: "A".repeat(64) }, { sha256: "f".repeat(63) }, { encoding: "utf8" }, { chunk: "broken=" }, { ref: { runId: "", seq: 2 } }]) {
    assert.equal(validators.validateCompanionEventDetail({ ...detail, ...patch }), false)
  }
  assert.equal(validators.validateCompanionEventsPageResponse({ ok: false, page }), false)
  assert.equal(validators.validateCompanionEventDetailResponse({ ok: false, detail }), false)
  assert.equal(validators.validateCompanionEventsPageResponse({ ok: true, ...page }), false)
  assert.equal(validators.validateCompanionEventDetailResponse({ ok: true, ...detail }), false)
  // A present malformed page cannot escape via the compatible legacy arm.
  assert.equal(validators.validateCompanionEventsReceiveResponse({ ok: true, events: [], page: { ...page, v: 2 } }), false)
  assert.equal(validators.validateCompanionEventsReceiveResponse({ ok: false, events: [], page }), false)
  assert.equal(validators.validateCompanionEventsReceiveResponse({ page }), false)
  const discontinuous = { ...page, nextAfterSeq: page.nextAfterSeq + 1 }
  assert.equal(validators.validateCompanionEventsPage(discontinuous), true)
  assert.equal(producer.readCodevalancheAgentRunEventsPage(discontinuous, { runId: "run_fixture", afterSeq: 0, pageSize: 128 }).ok, false)
  const truncated = { ...detail, chunk: "eA==" }
  assert.equal(validators.validateCompanionEventDetail(truncated), true)
  assert.equal(producer.readCodevalancheAgentRunEventDetailChunk(truncated, { gap: page.gap, offset: 0 }).ok, false)
})

test("S1 P3 capability advertisement derives once and decoding retains future versions and legacy absence", () => {
  const schema = JSON.parse(readFileSync(path.join(root, "desktop/bridge/companionProtocol.schema.json")))
  const files = buildCompanionArtifacts(root)
  const advertised = JSON.parse(files["companionProtocol.contract.json"])
  const registry = JSON.parse(readFileSync(path.join(root, "desktop/bridge/companionContract.consumers.json")))
  for (const record of registry.p3WireInterfaces) {
    assert.match(record.status, /^pending-/)
    for (const name of record.contracts) assert.ok(schema.$defs[name], `${record.owner}: ${name}`)
    for (const name of record.validators || []) assert.equal(typeof validators[name], "function", `${record.owner}: ${name}`)
  }
  assert.deepEqual(advertised, { companionBridgeProtocolVersion: schema.companionBridgeProtocolVersion, ...schema["x-companion-capabilities"] })
  // #118: conversationControlVersions advertises the conversation-control routes (additive; old readers ignore it).
  assert.deepEqual(advertised, { companionBridgeProtocolVersion: 1, agentRunEventsPageVersions: [1], agentRunEventDetailEncoding: "base64", conversationControlVersions: [1] })
  const old = { workspaces: [] }
  const current = { ...old, companionProtocol: advertised }
  // Four source compatibility cells: old readers ignore the additive field; new readers accept absence.
  const oldSchema = JSON.parse(legacy("companionProtocol.schema.1c1c6756.json"))
  assert.equal(oldSchema.$defs.CompanionOptionsResponse.properties.companionProtocol, undefined)
  const oldDecoder = new Ajv({ strict: false }).compile({ ...oldSchema, $ref: "#/$defs/CompanionOptionsResponse" })
  for (const [client, decode] of [["old", oldDecoder], ["new", validators.validateCompanionOptionsResponse]]) {
    for (const [desktop, body] of [["old", old], ["new", current]]) assert.equal(decode(body), true, `desktop=${desktop}, mobile=${client}`)
  }
  const future = { ...advertised, agentRunEventsPageVersions: [2, 1, 7] }
  assert.equal(validators.validateCompanionProtocolMetadata(future), true)
  assert.deepEqual(future.agentRunEventsPageVersions, [2, 1, 7])
  assert.equal(validators.validateCompanionOptionsResponse({ ...old, companionProtocol: { ...advertised, agentRunEventsPageVersions: [7] } }), true)
  for (const metadata of [null, {}, { ...advertised, agentRunEventsPageVersions: ["1"] }, { ...advertised, agentRunEventsPageVersions: [0] }, { ...advertised, agentRunEventsPageVersions: [Infinity] }, { ...advertised, agentRunEventDetailEncoding: null }]) {
    assert.equal(validators.validateCompanionOptionsResponse({ ...old, companionProtocol: metadata }), false)
  }
  assert.equal(validators.validateCompanionOptionsResponse({ ok: false, error: "forbidden" }), false)
  assert.equal(validators.validateCompanionEventsResponse({ events: [events[0]] }), true)
})

test("S1 P3 copied artifacts pass check without writes and mobile drift is detected in place", () => {
  const files = buildCompanionArtifacts(root)
  const copied = path.join(scratch, "copied-generated")
  writeOrCheckCompanionArtifacts(files, copied, false)
  writeOrCheckCompanionArtifacts(files, copied, true)
  const mutant = path.join(copied, "companionProtocol.contract.json")
  const drift = JSON.stringify({ companionBridgeProtocolVersion: 1 }) + "\n"
  writeFileSync(mutant, drift)
  assert.throws(() => writeOrCheckCompanionArtifacts(files, copied, true), /drift/)
  assert.equal(readFileSync(mutant, "utf8"), drift)
  const mobile = process.env.COMPANION_P3_MOBILE_ROOT
  if (!mobile) return
  for (const [name, text] of Object.entries(files)) {
    assert.equal(readFileSync(path.join(mobile, "src/features/transport/generated", name), "utf8"), text)
  }
  const snapshot = () => Object.keys(files).map(name => readFileSync(path.join(mobile, "src/features/transport/generated", name), "utf8"))
  const before = snapshot()
  const checked = spawnSync(process.execPath, ["scripts/generate-companion-contracts.mjs", "--check", "--mobile-root", mobile], { cwd: root, encoding: "utf8" })
  assert.equal(checked.status, 0, checked.stderr)
  assert.deepEqual(snapshot(), before)
})

test("S1 P3 nested page and envelope guards retain the stack safe dynamic JSON domain", () => {
  const payload = JSON.parse("[".repeat(20000) + "0" + "]".repeat(20000))
  const value = { v: 1, afterSeq: 0, nextAfterSeq: 1, headSeq: 1, complete: true, events: [{ ...events[0], payload }] }
  assert.equal(validators.validateCompanionEventsPage(value), true)
  assert.equal(validators.validateCompanionEventsPageResponse({ ok: true, page: value, state: payload }), true)
  assert.equal(validators.validateCompanionEventsReceiveResponse({ ok: true, page: value }), true)
  const cycle = {}; cycle.self = cycle
  assert.equal(validators.validateCompanionEventsPage({ ...value, events: [{ ...events[0], payload: cycle }] }), false)
  assert.equal(validators.validateCompanionEventsPageResponse({ ok: true, page: value, state: cycle }), false)
})

test("S1 P3 generated types bind nested envelopes to the canonical inner bodies", () => {
  const files = buildCompanionArtifacts(root)
  const file = path.join(scratch, "type-proof.ts")
  writeFileSync(file, files["companionContracts.d.ts"] + `
declare const page: CompanionEventsPage;
declare const detail: CompanionEventDetail;
const pageResponse: CompanionEventsPageResponse = { ok: true, page };
const detailResponse: CompanionEventDetailResponse = { ok: true, detail };
const samePage: CompanionEventsPage = pageResponse.page;
const sameDetail: CompanionEventDetail = detailResponse.detail;
const metadata: CompanionProtocolMetadata = { companionBridgeProtocolVersion: 1, agentRunEventsPageVersions: [7, 1], agentRunEventDetailEncoding: "base64" };
// @ts-expect-error the actual inner page has no outer runId field
const flatRun: string = page.runId;
// @ts-expect-error gap identity is nested under ref
const flatGap: string = page.gap!.runId;
// @ts-expect-error detail identity is nested under ref
const flatDetail: string = detail.runId;
// @ts-expect-error an API page envelope requires its page
const missingPage: CompanionEventsPageResponse = { ok: true };
// @ts-expect-error the successful detail guard never grants authority to a refusal
const refusal: CompanionEventDetailResponse = { ok: false, detail };
`)
  const program = ts.createProgram([file], { noEmit: true, strict: true, types: [], target: ts.ScriptTarget.ES2022 })
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")), [])
})
