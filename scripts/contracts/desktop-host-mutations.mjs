// Synchronization, native ownership, bridge routing and renderer behavior
// are deliberately separate. Only native edits count as Rust mutations.
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { mutateDeclaration, planMutations } from "./agent-action-mutation-plan.mjs"
import { verifyCases } from "./check-agent-actions.mjs"
import { desktopMutationPlan, desktopRoutes, verifyDesktopMutations } from "./desktop-host-mutation-plan.mjs"
import { desktopConsumerCases } from "./desktop-host-mutation-consumers.mjs"
import { generateDesktopHost } from "./generate-desktop-host.mjs"
import { sameSet, tauriRegistry } from "./operation-inventory-tauri.mjs"

const root = new URL("../../", import.meta.url)
const artifact = "lib/generated/contracts/desktop-host/index.ts"
const bridge = "desktop/src-tauri/src/desktop-host-bridge.js"
const shim = "desktop/src-tauri/src/host_bridge.rs"
const commands = "desktop/src-tauri/src/commands/"
const physical = file => readFileSync(new URL(file, root), "utf8").replaceAll("\r\n", "\n")

function need(condition, reason) {
  if (!condition) throw new Error("DesktopHost mutation: " + reason)
}

export function replaceOne(source, before, after) {
  need(before !== after && before && source.split(before).length === 2, "stale or ambiguous mutation anchor")
  return source.replace(before, () => after)
}

function rows(text) {
  const block = /export interface DesktopHostCommands \{([\s\S]*?)\n\}/u.exec(text)?.[1]?.trimEnd()
  need(block, "missing command interface")
  const results = [...block.matchAll(/^  (\w+): \{ args: (.+); result: (.+) \}$/gmu)]
    .map(([line, name, args, result]) => ({ name, line, args: { type: args }, result: { type: result } }))
  need(results.length === block.trim().split("\n").length, "unparsed command row")
  return results
}

// Change a single saved cell. The generated artifact with a mutated type is
// compared as text, never evaluated. Unknown cells are also checked for drift.
export function checkDesktopCells(baseline, names, record) {
  const initial = rows(baseline)
  const byName = new Map(initial.map(row => [row.name, row]))
  need(initial.length === byName.size && names.length && new Set(names).size === names.length, "invalid row selection")
  for (const name of names) {
    const source = byName.get(name)
    need(source, "missing command " + name)
    const declaration = { args: source.args, result: source.result }
    const plan = planMutations("tauri:" + name, declaration)
    need(plan.length === 2, "expected two cells for " + name)
    for (const item of plan) {
      const altered = mutateDeclaration(declaration, item)
      const line = "  " + name + ": { args: " + altered.args.type + "; result: " + altered.result.type + " }"
      const stale = replaceOne(baseline, source.line, line)
      const changed = rows(stale)
      need(stale !== baseline && changed.length === initial.length, "invalid edit " + item.id)
      const differences = []
      for (const [index, row] of changed.entries()) {
        need(row.name === initial[index].name, "altered command identity")
        for (const side of ["args", "result"]) {
          if (row[side].type !== initial[index][side].type) differences.push("artifact:" + row.name + ":" + side)
        }
      }
      need(differences.length === 1, "mutation did not isolate one cell")
      record("sync", item.id, differences[0])
    }
  }
}

const directSources = [
  "commands/mod", "commands/attachment_selection", "commands/diagnostic_export", "commands/host_load",
  "commands/menu_shell", "commands/voice_synthesis", "window/close_gate", "window/controls",
].map(file => "desktop/src-tauri/src/" + file + ".rs")

// A macro command owns a dispatch path. A direct command instead owns
// the annotated function name. Change only one token in each variant.
export function desktopRouteEdits(read, operation) {
  const name = operation.id.slice("tauri:".length)
  need(operation.id === "tauri:" + name && desktopRoutes.includes(name), "unplanned route")
  const path = operation.methodName
  let native
  if (path) {
    const binding = name + ' => ("' + path + '",'
    native = [shim, binding, name + ' => ("' + path + '_changed",']
  } else {
    const declaration = new RegExp("#\\[tauri::command\\]\\s*pub (?:async )?fn " + name + "\\(", "gu")
    const owners = directSources.flatMap(file =>
      [...read(file).matchAll(declaration)].map(([text]) => [file, text, text.slice(0, -1) + "_changed("]))
    need(owners.length === 1, "missing or repeated Rust command " + name)
    native = owners[0]
  }
  const calls = [...read(bridge).matchAll(new RegExp("(call|noArgs|invokeRaw)\\('" + name + "'", "gu"))]
  need(calls.length === 1, "missing or repeated Studio call " + name)
  const call = calls[0][0]
  return [
    [...native, "native"],
    [bridge, call, call.slice(0, -1) + "_changed'", "adapter"],
  ]
}

function routes(read, operations, record) {
  for (const name of desktopRoutes) {
    const id = "tauri:" + name
    const operation = operations.find(item => item.id === id)
    need(operation, "missing route " + name)
    for (const [file, original, changed, group] of desktopRouteEdits(read, operation)) {
      const source = replaceOne(read(file), original, changed)
      let reason
      try {
        generateDesktopHost(key => key === file ? source : read(key))
      } catch (error) {
        if (error?.constructor !== Error) throw error
        reason = error.message
      }
      need(reason, "route accepted " + group + " " + name)
      record(group, id + ":" + group + "-route", reason)
    }
  }
}

function ownerLimits(read, baseline, record) {
  const outputs = {}
  for (const [name, file, before, after, oldValue, newValue] of [
    ["workspace", commands + "validation.rs", "value.len() > 32_767", "value.len() > 32_768",
      "const workspaceFolderMaxBytes = 32767", "const workspaceFolderMaxBytes = 32768"],
    ["pty", commands + "pty.rs", "MAXIMUM_WRITE_LENGTH: usize = 64 * 1024", "MAXIMUM_WRITE_LENGTH: usize = 65 * 1024",
      '"writeUtf16":65536', '"writeUtf16":66560'],
  ]) {
    const mutated = replaceOne(read(file), before, after)
    const next = generateDesktopHost(key => key === file ? mutated : read(key))
    need(next === replaceOne(baseline, oldValue, newValue), "unexpected limit delta " + name)
    need(isDeepStrictEqual(rows(next), rows(baseline)), "signature changed for limit-only edit")
    outputs[name] = next
    record("native", "owner:" + name + ":limit", "projection:" + name)
  }
  return outputs
}

// Run only in memory. The gate and CLI always require the complete plan.
async function collectDesktopCases(read, operations, cells) {
  const plan = desktopMutationPlan(operations)
  const observed = Object.fromEntries(Object.keys(plan).map(key => [key, []]))
  const record = (group, id, actual) => {
    const expected = plan[group].get(id)
    need(expected && actual === expected, "wrong or unexpected observation " + id)
    observed[group].push({ id, expected, actual, detected: true })
  }
  const baseline = generateDesktopHost(read)
  need(baseline === read(artifact), "regenerate DesktopHost before mutation checks")
  const names = rows(baseline).map(row => row.name)
  const required = names.flatMap(name => ["args", "result"].map(side => "tauri:" + name + ":type/" + side + "/type"))
  sameSet([...plan.sync.keys()], required, "DesktopHost projections")
  checkDesktopCells(baseline, cells ?? names, record)
  routes(read, operations, record)
  const regenerated = ownerLimits(read, baseline, record)
  await desktopConsumerCases({ read, replaceOne, baseline, regenerated, artifact, bridge, generate: generateDesktopHost, record })
  const groups = {}
  for (const [group, cases] of Object.entries(observed)) {
    const detected = new Set(cases.map(item => item.id)).size
    const invalid = cases.length - detected
    const missed = plan[group].size - detected
    groups[group] = { ok: !invalid && !missed, total: plan[group].size, detected, invalid, missed, cases }
  }
  return { check: "desktop-host-mutations", ok: Object.values(groups).every(group => group.ok), groups }
}

async function main() {
  need(process.argv.length === 2, "no command-line options accepted")
  const cache = new Map()
  const read = file => {
    if (!cache.has(file)) cache.set(file, physical(file))
    return cache.get(file)
  }
  const operations = tauriRegistry(read)
  const report = await collectDesktopCases(read, operations)
  verifyDesktopMutations(operations, report, verifyCases)
  for (const [file, text] of cache) need(text === physical(file), "concurrent source edit " + file)
  return report
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.stdout.write(JSON.stringify(await main()) + "\n")
  } catch (error) {
    const message = String(error.message).split(/\r?\n/u)[0].slice(0, 200)
    process.stdout.write(JSON.stringify({ ok: false, check: "desktop-host-mutations", invalid: 1, message }) + "\n")
    process.exitCode = 1
  }
}
