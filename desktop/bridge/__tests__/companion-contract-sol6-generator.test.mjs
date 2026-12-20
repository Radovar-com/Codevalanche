import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, symlinkSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import test from "node:test"
import ts from "typescript"
import Ajv from "ajv"
import standalone from "ajv/dist/standalone/index.js"
import { buildCompanionArtifacts, emitCompanionType, writeOrCheckCompanionArtifacts } from "../../../scripts/generate-companion-contracts.mjs"

const root = fileURLToPath(new URL("../../..", import.meta.url))
const schema = JSON.parse(readFileSync(path.join(root, "desktop/bridge/companionProtocol.schema.json")))
const scratch = mkdtempSync(path.join(tmpdir(), "companion-sol6-"))
writeFileSync(path.join(scratch, "package.json"), '{"type":"module"}')
const files = buildCompanionArtifacts(root)
writeOrCheckCompanionArtifacts(files, scratch, false)
const validators = await import(pathToFileURL(path.join(scratch, "companionValidators.js")))
test.after(() => rmSync(scratch, { recursive: true, force: true }))
const event = payload => ({ v: 1, runId: "r", seq: 1, ts: "now", kind: "future.kind", payloadV: 1, payload })

test("sol6 dynamic JSON accepts deeply nested arrays and objects without recursion or mutation", () => {
  for (const depth of [5000, 20000]) {
    const payload = JSON.parse("[".repeat(depth) + "0" + "]".repeat(depth))
    assert.equal(validators.validateCompanionAgentEvent(event(payload)), true)
    assert.equal(validators.validateCompanionReadableAgentEvent({ runId: "r", seq: 1, ts: "now", kind: "future.kind", payload }), true)
    assert.equal(validators.validateCompanionAgentEventPayload(payload), true)
    assert.equal(validators.validateCompanionJsonValue(payload), true)
    let objects = "🧊\u0000\ud800"
    for (let n = 0; n < depth; n++) objects = { provider: objects }
    assert.equal(validators.validateCompanionJsonValue(objects), true)
    let leaf = objects
    for (let n = 0; n < depth; n++) leaf = leaf.provider
    assert.equal(leaf, "🧊\u0000\ud800")
  }
})

test("sol6 dynamic JSON accepts shared acyclic aliases and refuses cycles and non JSON leaves", () => {
  const shared = { words: [null, true, 1, "日本語"] }
  assert.equal(validators.validateCompanionJsonValue({ a: shared, b: shared }), true)
  const cycle = {}; cycle.self = cycle
  const arrayCycle = []; arrayCycle.push(arrayCycle)
  for (const payload of [cycle, arrayCycle, { nested: [cycle] }]) {
    assert.equal(validators.validateCompanionAgentEvent(event(payload)), false)
  }
  for (const invalid of [NaN, Infinity, -Infinity, undefined, 1n, Symbol("x"), () => 1]) {
    assert.equal(validators.validateCompanionJsonValue({ nested: [invalid] }), false)
  }
  assert.equal(validators.validateCompanionJsonValue([,]), false)
})

test("sol6 dynamic guard stays at schema subtrees and retains optional undefined omission", () => {
  const value = { workspaceRoot: "/fixture", prompt: "words", modelId: "m", conversationId: undefined }
  assert.equal(validators.validateCompanionRunStartInput(value), true)
  assert.ok(Object.hasOwn(value, "conversationId"))
  assert.equal(value.conversationId, undefined)
  assert.equal(validators.validateCompanionEventsResponse({ events: [], state: undefined }), true)
  assert.equal(validators.validateCompanionReadableAgentEvent({ runId: "r", seq: 1, ts: "now", kind: "future.kind", payload: undefined }), true)
  assert.equal(validators.validateCompanionAgentEvent(event({ absent: undefined })), false)
  assert.equal(validators.validateCompanionAgentEvent(event(0)), true)
  assert.equal(validators.validateCompanionAgentEvent({ ...event(0), seq: Infinity }), false)
})

test("sol6 generator remains deterministic portable and check detects drift without writing", () => {
  assert.deepEqual(files, buildCompanionArtifacts(root))
  assert.deepEqual(JSON.parse(files["companionProtocol.schema.json"]), schema)
  assert.doesNotMatch(files["companionValidators.js"], /\b(?:require|import|eval|Function|process|Buffer|global|globalThis)\b|node:/)
  writeOrCheckCompanionArtifacts(files, scratch, true)
  const mutant = path.join(scratch, "companionContracts.d.ts")
  writeFileSync(mutant, "manual mutation\n")
  assert.throws(() => writeOrCheckCompanionArtifacts(files, scratch, true), /drift/)
  assert.equal(readFileSync(mutant, "utf8"), "manual mutation\n")
  writeFileSync(mutant, files["companionContracts.d.ts"])
})

test("sol6 emitter fails closed on unsupported structural combinations and references", () => {
  const object = { type: "object", properties: {} }
  const mutants = [
    { ...object, allOf: [{ type: "object", properties: { requiredTag: { type: "string" } }, required: ["requiredTag"] }] },
    { ...object, patternProperties: { "^x": { type: "string" } } },
    { ...object, if: { required: ["tag"] }, then: { required: ["name"] } },
    { ...object, dependencies: { tag: ["name"] } },
    { ...object, oneOf: [{ required: ["tag"] }, { required: ["other"] }] },
    { oneOf: [{ type: "object", properties: { a: { type: "string" } } }, { type: "object", properties: { b: { type: "string" } } }] },
    { type: "array", items: { type: "string" }, contains: { allOf: [{ const: "tag" }] } },
    { ...object, contains: { const: "tag" } },
    { ...object, anyOf: [{ required: ["missing"] }] },
    { $ref: "#/$defs/CompanionJsonValue", type: "string" },
    { $ref: "https://fixture/schema" },
    { $ref: "#/$defs/Missing" },
  ]
  for (const mutant of mutants) assert.throws(() => emitCompanionType(mutant, schema.$defs), /Unsupported|Missing/)
})

test("sol6 emitted question alternatives enforce a present answer while preserving optional fields", () => {
  const source = path.join(scratch, "type-proof.ts")
  writeFileSync(source, files["companionContracts.d.ts"] + `
const selected: CompanionQuestionAnswer = { selectedOptionIds: [] };
const text: CompanionQuestionAnswer = { freeText: "" };
const both: CompanionQuestionAnswer = { selectedOptionIds: ["a"], freeText: "words" };
// @ts-expect-error a question answer needs at least one answer field
const missing: CompanionQuestionAnswer = {};
const optional: CompanionRunStartInput = { workspaceRoot: "/fixture", prompt: "words", modelId: "m" };
const pairCode: CompanionPairRequest = { code: "123456" };
const pairNonce: CompanionPairRequest = { nonce: "nonce" };
// @ts-expect-error mutually exclusive pairing inputs
const pairBoth: CompanionPairRequest = { code: "123456", nonce: "nonce" };
`)
  const program = ts.createProgram([source], { noEmit: true, strict: true, types: [], target: ts.ScriptTarget.ES2022 })
  const diagnostics = ts.getPreEmitDiagnostics(program)
  assert.deepEqual(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")), [])
  assert.equal(validators.validateCompanionQuestionAnswer({}), false)
  assert.equal(validators.validateCompanionQuestionAnswer({ freeText: "" }), true)
})

test("sol6 dynamic JSON retains the canonical shallow Ajv domain", () => {
  const corpus = [[null, true], [true, true], [false, true], [0, true], [-0, true], [1.5, true], ["🧊日本語", true], [[], true], [{}, true],
    [{ futureProvider: [true, { words: "unchanged" }] }, true], [Object.create({ inherited: 2 }), true],
    [Object.create({ inherited: undefined }), false], [new Date(0), true], [{ invalid: Infinity }, false],
    [{ invalid: undefined }, false], [[undefined], false], [[,], false], [1n, false], [() => 1, false],
  ]
  for (const [value, expected] of corpus) {
    assert.equal(validators.validateCompanionJsonValue(value), expected)
  }
})

test("sol6 recursive JSON projection refuses canonical semantic mutations", () => {
  const alternate = path.join(scratch, "mutant-root")
  mkdirSync(path.join(alternate, "desktop/bridge"), { recursive: true })
  symlinkSync(path.join(root, "node_modules"), path.join(alternate, "node_modules"), "junction")
  for (const mutate of [
    s => { s.$defs.CompanionJsonValue.anyOf[2].maximum = 1 },
    s => { s.$defs.CompanionJsonValue.anyOf[4].items.$ref = "#/$defs/CompanionQuestionAnswer" },
    s => { s.$defs.CompanionJsonValue.anyOf.push({ type: "integer" }) },
  ]) {
    const mutant = structuredClone(schema); mutate(mutant)
    writeFileSync(path.join(alternate, "desktop/bridge/companionProtocol.schema.json"), JSON.stringify(mutant))
    assert.throws(() => buildCompanionArtifacts(alternate), /Unsupported.*CompanionJsonValue/)
  }
})

test("sol6 contains audits an existential array refinement without narrowing every raw row", async () => {
  const rawRows = {
    type: "array", items: { $ref: "#/$defs/CompanionJsonValue" },
    contains: {
      type: "object", properties: {
        at: { $ref: "#/$defs/CompanionJsonValue" },
        routeId: { type: "string", minLength: 1 },
        outcome: { type: "string", minLength: 1 },
      }, required: ["at", "routeId", "outcome"], additionalProperties: true,
    },
  }
  assert.equal(emitCompanionType(rawRows, schema.$defs), "(CompanionJsonValue)[]")
  const alternate = path.join(scratch, "contains-root")
  mkdirSync(path.join(alternate, "desktop/bridge"), { recursive: true })
  symlinkSync(path.join(root, "node_modules"), path.join(alternate, "node_modules"), "junction")
  const candidate = structuredClone(schema)
  candidate.$defs.CompanionAuditReceiveSol6Proof = {
    type: "object", properties: { entries: rawRows, chainValid: { $ref: "#/$defs/CompanionJsonValue" } },
    required: ["entries"], additionalProperties: true,
  }
  writeFileSync(path.join(alternate, "desktop/bridge/companionProtocol.schema.json"), JSON.stringify(candidate))
  const generated = buildCompanionArtifacts(alternate)
  assert.deepEqual(generated, buildCompanionArtifacts(alternate))
  assert.doesNotMatch(generated["companionValidators.js"], /\b(?:require|import|eval|Function|process|Buffer|global|globalThis)\b|node:/)
  writeOrCheckCompanionArtifacts(generated, path.join(alternate, "out"), false)
  const { validateCompanionAuditReceiveSol6Proof: validate } = await import(pathToFileURL(path.join(alternate, "out/companionValidators.js")))
  const viable = { at: null, routeId: "route", outcome: "pass" }
  const mixed = { entries: [null, "legacy junk", {}, viable], chainValid: "legacy true" }
  assert.equal(validate(mixed), true)
  assert.deepEqual(mixed.entries, [null, "legacy junk", {}, viable])
  for (const entries of [[], [null, "legacy junk", {}], [{ ...viable, routeId: "" }], [{ ...viable, outcome: "" }], [{ routeId: "route", outcome: "pass" }], [viable, undefined]]) {
    assert.equal(validate({ entries }), false)
  }
  const source = path.join(alternate, "contains-type-proof.ts")
  writeFileSync(source, generated["companionContracts.d.ts"] + `
const raw: CompanionAuditReceiveSol6Proof = { entries: [null, "legacy junk", {}, { at: null, routeId: "route", outcome: "pass" }], chainValid: "legacy true" };
// @ts-expect-error the existential witness does not make every raw entry a normalized row
const normalized: { at: number; routeId: string; outcome: string }[] = raw.entries;
`)
  const program = ts.createProgram([source], { noEmit: true, strict: true, types: [], target: ts.ScriptTarget.ES2022 })
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")), [])
})

test("sol6 embedded JSON helper generates identical checkable validators from LF and CRLF checkouts", async () => {
  const alternate = path.join(scratch, "line-endings-root")
  mkdirSync(alternate)
  symlinkSync(path.join(root, "node_modules"), path.join(alternate, "node_modules"), "junction")
  const helperSource = readFileSync(path.join(root, "scripts/companion-contract-json.mjs"), "utf8").replace(/\r\n/g, "\n")
  const outputs = []
  for (const [name, source] of [["lf", helperSource], ["crlf", helperSource.replace(/\n/g, "\r\n")]]) {
    const helperFile = path.join(alternate, `${name}.mjs`)
    writeFileSync(helperFile, source)
    const { addCompanionJsonKeyword, projectCompanionRuntimeSchema } = await import(pathToFileURL(helperFile))
    const ajv = new Ajv({ strict: true, strictNumbers: true, code: { source: true, esm: true, lines: false, optimize: true } })
    addCompanionJsonKeyword(ajv)
    const validate = ajv.compile(projectCompanionRuntimeSchema({
      $defs: { CompanionJsonValue: schema.$defs.CompanionJsonValue }, $ref: "#/$defs/CompanionJsonValue",
    }))
    outputs.push(standalone(ajv, validate))
  }
  assert.equal(outputs[1], outputs[0], "checkout line endings must not change generated bytes")
  for (let i = 0; i < outputs.length; i++) {
    assert.doesNotMatch(outputs[i], /\r/)
    const out = path.join(alternate, `out-${i}`)
    const artifacts = { "companionValidators.js": outputs[i] }
    writeOrCheckCompanionArtifacts(artifacts, out, false)
    writeOrCheckCompanionArtifacts(artifacts, out, true)
    const { default: validate } = await import(pathToFileURL(path.join(out, "companionValidators.js")))
    assert.equal(validate(JSON.parse("[".repeat(5000) + "0" + "]".repeat(5000))), true)
  }
})

test("the generated pairing-envelope validator accepts an optional PC name and refuses an address-like one", async () => {
  const { validateCompanionPairingEnvelope } = await import("../generated/companionValidators.js")
  const base = { v: 3, bridgeId: "0707070707070707", tls: { spkiSha256: "x" }, endpoints: ["https://192.168.1.2:7788"], nonce: "a".repeat(64), code: "123456", expiresAt: 1 }
  assert.equal(validateCompanionPairingEnvelope(base), true)
  for (const ok of ["Studio-PC", "Birou Maintainer", "x".repeat(64), "ПК-Михай"]) assert.equal(validateCompanionPairingEnvelope({ ...base, hostName: ok }), true, ok)
  for (const bad of ["", "x".repeat(65), "192.168.1.5", "pc:7788", "https://pc", "a/b", "a\\b", "me@pc", " pad", "pad ", "a\nb", "a‮b", 7])
    assert.equal(validateCompanionPairingEnvelope({ ...base, hostName: bad }), false, JSON.stringify(bad))
})
