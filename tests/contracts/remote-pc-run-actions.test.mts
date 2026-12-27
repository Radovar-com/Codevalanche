import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { generateDesktopHost } from "../../scripts/contracts/generate-desktop-host.mjs"
import { CODEVALANCHE_DESKTOP_HOST_CAPABILITIES as capabilities } from "../../lib/desktop/codevalancheDesktopHostContract.ts"
import { createCodevalancheRemotePcsClient } from "../../lib/desktop/codevalancheRemotePcs.ts"
import {
  CODEVALANCHE_REMOTE_PCS_REQUEST_GUARDS as guards,
  isCodevalancheDesktopHostRemotePcsFollowResult as isFollow,
  isCodevalancheDesktopHostRemotePcsWriteAnswer as isWrite,
} from "../../lib/desktop/host-contract/codevalancheDesktopHostRemotePcsSchemas.ts"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replace(/\r\n/g, "\n")
const fixtures = (name: string) => JSON.parse(read("desktop/src-tauri/tests/" + name + ".json"))
const corpus = fixtures("remote-pc-run-actions")
const existing = fixtures("remote-pcs-result-parity")
const { methods } = fixtures("bridge-execution.expected")
const contracts = "lib/generated/contracts/desktop-host/index.ts"
const manifest = "desktop/src-tauri/build.rs"
const registration = "desktop/src-tauri/src/lib.rs"
const shim = "desktop/src-tauri/src/host_bridge.rs"
const bridge = "desktop/src-tauri/src/desktop-host-bridge.js"
const schema = "lib/desktop/host-contract/codevalancheDesktopHostRemotePcsSchemas.ts"
const paths = [...corpus.actions, corpus.projection]
const checks = new Map<string, (value: unknown) => boolean>([
  ["remotePcs.answerApproval", guards.isCodevalancheDesktopHostRemotePcsApprovalCommand],
  ["remotePcs.answerQuestion", guards.isCodevalancheDesktopHostRemotePcsQuestionCommand],
  ["remotePcs.stop", guards.isCodevalancheDesktopHostRemotePcsRunCommand],
  ["remotePcs.followRun", guards.isCodevalancheDesktopHostRemotePcsRunCommand],
])

function nonempty(values: unknown[]) {
  assert.ok(Array.isArray(values) && values.length > 0)
  return values
}

function verifyProjection(readFile: (path: string) => string) {
  const output = generateDesktopHost(readFile)
  for (const { path, command } of paths) {
    const row = output.split("\n").find(line => line.startsWith("  " + command + ":"))
    assert.ok(row, "missing " + command)
    assert.doesNotMatch(row, /\b(?:unknown|any)\b/, "untyped " + command)
    assert.equal(readFile(manifest).split('"' + command + '",').length, 2, "manifest " + command)
    assert.equal(readFile(registration).split("host_bridge::" + command + ",").length, 2, "registration " + command)
    assert.ok(readFile(shim).includes(command + ' => ("' + path + '", HostGroup::RemotePcs),'), "group " + command)
    const entries = capabilities.filter(entry => entry.path === path)
    assert.equal(entries.length, 1, path)
    assert.equal(entries[0]!.kind, "command")
    assert.equal(entries[0]!.mutability, path === "remotePcs.followRun" ? "read" : "write")
  }
  assert.equal(output, read(contracts))
}

test("all three actions and their read projection have concrete Tauri contracts", () => {
  assert.deepEqual(paths.map(row => [row.operation, row.path, row.command]), [
    ["runs.approve", "remotePcs.answerApproval", "remote_pcs_answer_approval"],
    ["runs.question", "remotePcs.answerQuestion", "remote_pcs_answer_question"],
    ["runs.cancel", "remotePcs.stop", "remote_pcs_stop"],
    [undefined, "remotePcs.followRun", "remote_pcs_follow_run"],
  ])
  verifyProjection(read)
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const config = ts.readConfigFile(root + "tsconfig.json", ts.sys.readFile)
  assert.equal(config.error, undefined)
  const options = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, root)
  assert.deepEqual(options.errors, [])
  const program = ts.createProgram([fileURLToPath(new URL("./remote-pc-run-actions.types.ts", import.meta.url))],
    { ...options.options, noEmit: true, strict: true })
  const errors = ts.getPreEmitDiagnostics(program)
  assert.equal(errors.length, 0, ts.formatDiagnostics(errors, {
    getCanonicalFileName: file => file, getCurrentDirectory: () => process.cwd(), getNewLine: () => "\n",
  }))
})

test("lost DTO exports, wrong host groups and command rewrites are rejected", () => {
  verifyProjection(read)
  const change = (file: string, before: string, after: string, reason: RegExp) => {
    const source = read(file)
    assert.equal(source.split(before).length, 2, before)
    const changed = source.replace(before, after)
    assert.notEqual(changed, source)
    assert.throws(() => verifyProjection(path => path === file ? changed : read(path)), reason)
  }
  for (const name of ["RunCommand", "QuestionCommand", "ApprovalCommand", "WriteAnswer", "FollowResult"]) {
    const id = "type CodevalancheDesktopHostRemotePcs" + name + " ="
    change(schema, "export " + id, id, /untyped remote_pcs_/)
  }
  for (const { command, path } of paths) {
    const prefix = command + ' => ("' + path + '", '
    change(manifest, '"' + command + '",', '"unregistered",', /manifest remote_pcs_/)
    change(registration, "host_bridge::" + command + ",", "host_bridge::unregistered,", /registration remote_pcs_/)
    change(shim, prefix + "HostGroup::RemotePcs", prefix + "HostGroup::Other", /group remote_pcs_/)
    change(bridge, "call('" + command + "'", "call('unregistered'", /Missing Studio call remote_pcs_/)
  }
})

// Compare the entire vocabularies, including words a finite list of invalid examples
// would not exercise. Fail closed if a declaration becomes unreadable.
function rustWords(source: string, name: string): string[] {
  const declarations = [...source.matchAll(/^(?:pub )?const (\w+): &\[&str\] = &(\[[^\]]+\]);/gm)]
    .filter(match => match[1] === name)
  assert.equal(declarations.length, 1, name)
  const words = JSON.parse(declarations[0]![2]!.replace(/,\s*\]$/, "]"))
  assert.ok(Array.isArray(words) && words.length && words.every(word => typeof word === "string"), name)
  return words.sort()
}

function rendererWords(source: string, name: string): string[] {
  const tree = ts.createSourceFile(schema, source, ts.ScriptTarget.Latest)
  const declarations = tree.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations])
    .filter(entry => ts.isIdentifier(entry.name) && entry.name.text === name)
  assert.equal(declarations.length, 1, name)
  const initializer = declarations[0]!.initializer
  assert.ok(initializer && ts.isAsExpression(initializer) && ts.isArrayLiteralExpression(initializer.expression), name)
  return initializer.expression.elements.map(element => {
    assert.ok(ts.isStringLiteral(element), name)
    return element.text
  }).sort()
}

test("Rust and the renderer admit exactly the declared decisions and write errors", () => {
  const rust = read("desktop/src-tauri/src/commands/remote_pcs.rs")
  const renderer = read("lib/generated/contracts/desktop-host/pc-receipts.ts")
  const imported = read(schema).split('from "../../generated/contracts/desktop-host/pc-receipts.ts"')[0]
  for (const native of ["DECISIONS", "COMMON_ERRORS", "WRITE_ERRORS"]) {
    assert.match(imported, new RegExp("\\b" + native + "\\b", "u"))
    const words = rustWords(rust, native)
    assert.deepEqual(rendererWords(renderer, native), words)
    for (const word of words) {
      const changed = renderer.replaceAll(JSON.stringify(word), '"unlisted_word"')
      assert.notEqual(changed, renderer)
      assert.notDeepEqual(rendererWords(changed, native), words)
    }
  }
  assert.deepEqual(corpus.actions[0].valid.map((row: { decision: string }) => row.decision).sort(), rustWords(rust, "DECISIONS"))
  assert.deepEqual(corpus.validResults.flatMap((row: { error?: string }) => row.error ? [row.error] : []).sort(),
    [...rustWords(rust, "WRITE_ERRORS"), ...rustWords(rust, "COMMON_ERRORS")].sort())
  assert.deepEqual(corpus.followEnds.map((row: { ended: string }) => row.ended).sort(), rustWords(rust, "RUN_ENDS"))
})

test("every request has exact fields, a closed decision vocabulary and valid targets", () => {
  for (const { path, valid, invalid } of paths) {
    const guard = checks.get(path)
    assert.ok(guard, path)
    const base = methods[path].args.request
    assert.ok(guard(base), path)
    for (const key of Object.keys(base)) {
      const changed = { ...base }
      delete changed[key]
      assert.equal(guard(changed), false, path + " missing " + key)
      assert.equal(guard({ ...base, [key]: null }), false, path + " null " + key)
    }
    for (const [changes, accepted] of [[valid, true], [invalid, false], [corpus.invalidTargets, false]] as const) {
      for (const change of nonempty(changes)) {
        const candidate = Object.assign({}, base, change)
        assert.notDeepEqual(candidate, base)
        assert.equal(guard(candidate), accepted, path + " " + JSON.stringify(change))
      }
    }
    for (const [key, max] of [["runId", 128], ["requestId", 160], ["approvalId", 160]] as const) {
      if (!Object.hasOwn(base, key)) continue
      assert.equal(guard({ ...base, [key]: "x".repeat(max) }), true)
      assert.equal(guard({ ...base, [key]: "x".repeat(max + 1) }), false)
    }
  }
})

test("question counts, scalar keys and UTF-16 fields stop at the same boundaries", () => {
  const base = methods["remotePcs.answerQuestion"].args.request
  for (const extra of [0, 1]) {
    for (const answers of [
      Object.fromEntries(Array.from({ length: 20 + extra }, (_, n) => [n, { freeText: "x" }])),
      { q: { selectedOptionIds: Array(50 + extra).fill("x") } },
      { ["😀".repeat(160 + extra)]: { freeText: "x" } },
      { q: { selectedOptionIds: ["😀".repeat(80) + "x".repeat(extra)] } },
      { q: { freeText: "😀".repeat(5000) + "x".repeat(extra) } },
    ]) {
      assert.equal(guards.isCodevalancheDesktopHostRemotePcsQuestionCommand({ ...base, answers }), extra === 0)
    }
  }
})

function mockClient(source: string) {
  const calls: unknown[] = []
  let reply: unknown
  const window = {
    __TAURI_INTERNALS__: {
      transformCallback: () => 0,
      invoke: async (command: string, args: unknown) => {
        calls.push({ command, args: structuredClone(args) })
        if (reply instanceof Error) throw reply
        return reply
      },
    },
  }
  runInNewContext(source, {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 32, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const client = createCodevalancheRemotePcsClient(Reflect.get(window, "codevalancheDesktop").remotePcs)
  return async (path: string, response: unknown) => {
    reply = response
    calls.length = 0
    const { pcId, runId, approvalId, decision, requestId, answers } = methods[path].args.request
    const run = () => {
      switch (path) {
        case "remotePcs.answerApproval": return client.answerApproval(pcId, runId, approvalId, decision)
        case "remotePcs.answerQuestion": return client.answerQuestion(pcId, runId, requestId, answers)
        case "remotePcs.stop": return client.stop(pcId, runId)
        case "remotePcs.followRun": return client.followRun(pcId, runId)
        default: throw new Error("Unexpected method " + path)
      }
    }
    const result = await run()
    assert.deepEqual(calls, [methods[path]], "wire mismatch " + path)
    return result
  }
}

test("the real client and bridge preserve each wrapper and reject malformed or failed replies", async () => {
  const invoke = mockClient(read(bridge))
  const invalid = { ok: false, error: "remote_pcs_result_invalid" }
  for (const { path } of paths) {
    const follow = path === "remotePcs.followRun"
    const guard = follow ? isFollow : isWrite
    const family = follow ? "Follow" : "Write"
    for (const prefix of ["valid", "invalid"]) {
      const responses = [...nonempty(existing[prefix + family + "Results"])]
      if (follow && prefix === "valid") responses.push(...nonempty(corpus.followEnds))
      if (!follow) {
        responses.push(...nonempty(corpus[prefix + "Results"]))
        if (prefix === "invalid") responses.push(...nonempty(corpus.invalidPendingFlags))
      }
      for (const response of responses) {
        assert.equal(guard(response), prefix === "valid", path)
        assert.deepEqual(await invoke(path, response), prefix === "valid" ? response : invalid)
      }
    }
    assert.deepEqual(await invoke(path, new Error("offline")), invalid)
  }
})

test("a positional argument swap cannot pass command-name checks alone", async () => {
  const source = read(bridge)
  for (const { path, command } of paths) {
    const before = "call('" + command + "', { pcId, runId"
    assert.equal(source.split(before).length, 2)
    const changed = source.replace(before, "call('" + command + "', { pcId: runId, runId: pcId")
    await assert.rejects(mockClient(changed)(path, { ok: false, error: "pc_run_unknown" }), /wire mismatch/)
  }
})
