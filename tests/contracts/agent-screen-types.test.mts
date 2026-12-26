import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { generateAgentScreen } from "../../scripts/contracts/generate-agent-screen.mjs"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replace(/\r\n/g, "\n")
const output = "lib/generated/contracts/agent-screen/index.ts"
function mutate(file: string, from: string, to: string) {
  return generateAgentScreen((path: string) => {
    const source = read(path)
    if (!path.endsWith(file)) return source
    assert.ok(source.includes(from), from)
    return source.replace(from, to)
  })
}

test("all registered screen reads have an owner, including the two attachment formats and three streams", () => {
  const result = generateAgentScreen()
  assert.equal(result, read(output))
  const keys = [...result.matchAll(/method: "(\w+)"; path: "([^"]+)"; channel: "([^"]+)"/g)]
  assert.equal(new Set(keys.map(([, method, path]) => method + " " + path)).size, 27)
  assert.equal(new Set(keys.map(([, , path]) => path)).size, 23)
  assert.equal(keys.filter(([, , , channel]) => channel.startsWith("sse-")).length, 3)
  assert.match(result, /"chatAttachments.read".*channel: "bytes"; data: Uint8Array/)
  assert.match(result, /"chatAttachments.upload".*channel: "json"; data: .*"sizeBytes": number/)
  assert.match(result, /"runs.queuedSteer".*"messageId": string \| null/)
})

test("dropping a method on a surviving Rust path is detected", () => {
  assert.throws(() => mutate("http/bindings.rs", ', ("DELETE", "agent.run")', ""), /Missing native operation DELETE .*restart-intent/)
  assert.throws(() => mutate("http/bindings.rs", 'subagents",\n        methods: &[("POST"', 'subagents",\n        methods: &[("GET"'), /Unexpected native operation GET .*subagents/)
})

test("a missing or retyped field in the Rust queued reply breaks the generated reader", () => {
  const missing = mutate("runtime/queued_steer.rs", '            "messageId": self.message_id,\n', "")
  assert.doesNotMatch(missing, /"runs.queuedSteer".*"messageId"/)
  assert.notEqual(missing, read(output))
  const wrong = mutate("runtime/queued_steer.rs", "pub message_id: Option<String>", "pub message_id: Value")
  assert.match(wrong, /"runs.queuedSteer".*"messageId": unknown/)
  assert.notEqual(wrong, read(output))
})

test("the agent binds 27 screen reads without importing the client from the generated contract", () => {
  const projection = generateAgentScreen()
  assert.doesNotMatch(projection, /["'][^"'\n]*\/agent\/codevalancheAgent/)
  assert.doesNotMatch(projection, /\b(?:unknown|any)\b/)
  const path = (file: string) => fileURLToPath(new URL("../../" + file, import.meta.url))
  const entry = "lib/agent/codevalancheAgentScreen.ts"
  // Start only at the type entry point. No project-wide ambient declaration can supply a missing binding.
  const program = ts.createProgram([path(entry)], {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true, noEmit: true, strict: true, types: [],
  })
  const checker = program.getTypeChecker()
  function source(file: string) {
    const unit = program.getSourceFile(path(file))
    assert.ok(unit, file)
    return unit
  }
  for (const file of [entry, output]) {
    const unit = source(file)
    const errors = [...program.getSyntacticDiagnostics(unit), ...program.getSemanticDiagnostics(unit)]
    assert.deepEqual(errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")), [])
  }
  function exported(file: string, name: string) {
    const module = checker.getSymbolAtLocation(source(file))
    assert.ok(module, file)
    const item = checker.getExportsOfModule(module).find(symbol => symbol.name === name)
    assert.ok(item, name)
    return item.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(item) : item
  }
  function field(type: ts.Type, key: string) {
    const member = type.getProperty(key)
    assert.ok(member, key)
    return checker.getTypeOfSymbolAtLocation(member, source(output))
  }
  function equalTypes(actual: ts.Type, expected: ts.Type, id: string) {
    assert.equal((actual.flags | expected.flags) & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never), 0, id)
    assert.ok(checker.isTypeAssignableTo(actual, expected) && checker.isTypeAssignableTo(expected, actual), id)
  }
  const owner = (file: string, name: string) => checker.getDeclaredTypeOfSymbol(exported("lib/agent/" + file + ".ts", name))
  assert.ok(exported(entry, "AgentScreenData") === exported(output, "AgentScreenData"))
  const reads = checker.getDeclaredTypeOfSymbol(exported(output, "AgentScreenReads"))
  const data = (id: string) => field(field(reads, id), "data")
  assert.equal(reads.getProperties().length, 27)
  const messages = owner("codevalancheAgentMessage.generated", "AgentMessageResponses")
  const keys = [...projection.matchAll(/^  "([^"]+)": .*data: AgentMessageResponses\["([^"]+)"\]/gm)]
  assert.equal(keys.length, 17)
  for (const [, id, key] of keys) {
    assert.equal(id, key)
    equalTypes(data(id), field(messages, key), id)
  }
  for (const [id, file, name] of [
    ["live.stream", "codevalancheAgentRunningWork", "CodevalancheRunningWorkObservationFrame"],
    ["runs.list", "codevalancheAgentProtocolClient", "CodevalancheAgentRunHistoryResponse"],
    ["runs.events.detail", "codevalancheAgentRunEventsPage", "CodevalancheAgentRunEventDetailResponse"],
    ["runs.observe", "codevalancheAgentProtocolStreamClient", "CodevalancheAgentRunObservationOutcome"],
    ["runs.steps", "codevalancheAgentRunStepsClient", "CodevalancheAgentRunStepsFetchResult"],
    ["runs.execute.stream", "codevalancheAgentApiResponse", "CodevalancheAgentApiResponse"],
  ]) equalTypes(data(id), owner(file, name), id)
  equalTypes(field(data("runs.queuedSteer"), "snapshot"), owner("codevalancheSteerClientOutboxContract", "SteerClientJson"), "snapshot")
  assert.equal(checker.typeToString(data("runs.subagents")), "boolean")
})
