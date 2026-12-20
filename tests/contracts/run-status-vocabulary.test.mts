// The reduced run state's vocabulary comes from Rust. The Studio projection
// also has presentation statuses, and the status table covers both sets.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_AGENT_RUN_TABLE_STATUSES, hasCodevalancheAgentRunStatusCapability } from "../../lib/agent/codevalancheAgentRunStatusTable.ts"

const root = path.join(import.meta.dirname, "..", "..")
const read = (file: string) => readFileSync(path.join(root, file), "utf8").replace(/\r\n/gu, "\n")
const readCandidate = (file: string) => {
  const revision = process.argv[2]
  return revision ? execFileSync("git", ["show", "--end-of-options", `${revision}:${file}`], { cwd: root, encoding: "utf8" }) : read(file)
}
const runtime = "desktop/native/rust/codevalanche-agent-runtime/src"
const generated = "lib/generated/contracts/agent-message/index.ts"
const platformKernel = "lib/agent/codevalancheAgentPlatformKernel.ts"
const contract = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")) as {
  runStatuses: string[]
  projectionStatuses: string[]
}

/** The members of `export type <name> =` followed by `| "a"` lines. */
function unionMembers(file: string, name: string, source = read(file)): string[] {
  const start = source.indexOf(`export type ${name} =`)
  assert.ok(start >= 0, `${name} must be declared in ${file}`)
  const members: string[] = []
  for (const line of source.slice(start).split("\n").slice(1)) {
    const member = /^\s*\|\s*"([a-z_]+)"\s*$/u.exec(line)
    if (!member) break
    members.push(member[1]!)
  }
  return members
}

test("the contract names both vocabularies, with no word twice", () => {
  for (const list of [contract.runStatuses, contract.projectionStatuses]) {
    assert.ok(Array.isArray(list) && list.length > 0)
    assert.equal(new Set(list).size, list.length)
    for (const status of list) assert.match(status, /^[a-z_]+$/u)
  }
})

test("the generated Rust run-status type is the public TypeScript contract", () => {
  assert.deepEqual(unionMembers(generated, "CodevalancheAgentRunStatus", readCandidate(generated)), contract.runStatuses)
  assert.match(readCandidate(platformKernel), /export type \* from "\.\/codevalancheAgentWireTypes\.ts"/u)
  assert.match(readCandidate("lib/agent/codevalancheAgentWireTypes.ts"), /export type \{ CodevalancheAgentRunStatus \} from "\.\.\/generated\/contracts\/agent-message\/index\.ts"/u)
})

test("the engine kernel cannot write a free-form run status", () => {
  const kernel = readCandidate(`${runtime}/kernel.rs`)
  const rawWrites = [...kernel.matchAll(/\b(?:s|state)\s*\[\s*"status"\s*\]\s*=(?!=)/gu)]
  assert.equal(rawWrites.length, 0, "run status must be written by the Rust enum")
  assert.match(kernel, /"status"\s*:\s*RunStatus::Idle\b/u, "the initial wire status must come from the enum too")
})

test("the screen's projection union is generated from the engine's StudioStatus", () => {
  assert.deepEqual(unionMembers(generated, "CodevalancheAgentStudioProjectionStatus", readCandidate(generated)), contract.projectionStatuses)
  const studio = read(`${runtime}/kernel_run_status.rs`).split("\npub(crate) enum StudioStatus {\n")[1]?.split("\n}")[0] ?? ""
  assert.deepEqual([...studio.matchAll(/#\[serde\(rename = "([a-z_]+)"\)\]/gu)].map(([, wire]) => wire), contract.projectionStatuses)
  const types = readCandidate("lib/agent/codevalancheAgentStudioProjectionTypes.ts")
  assert.match(types, /export type \{ CodevalancheAgentStudioProjectionStatus \} from "\.\.\/generated\/contracts\/agent-message\/index\.ts"/u)
  assert.doesNotMatch(types, /export type CodevalancheAgentStudioProjectionStatus =/u, "no hand-kept copy of the projection union")
})

test("the one status table has a row for every status of the contract and for no other", () => {
  assert.deepEqual([...CODEVALANCHE_AGENT_RUN_TABLE_STATUSES].sort(), [...new Set([...contract.runStatuses, ...contract.projectionStatuses])].sort())
})

test("the engine knows every status of the contract by the same word", () => {
  const enumSource = read(`${runtime}/kernel_run_status.rs`)
  const runStatusEnum = enumSource.split("\npub(crate) enum RunStatus {\n")[1]?.split("\n}")[0] ?? ""
  const variants = new Map([...runStatusEnum.matchAll(/#\[serde\(rename = "([a-z_]+)"\)\]\s+(\w+),/gu)].map(([, wire, variant]) => [variant!, wire!]))
  assert.deepEqual([...variants.values()], contract.runStatuses)
  for (const status of contract.projectionStatuses) {
    const found = execFileSync("git", ["grep", "-l", "-F", `"${status}"`, "--", runtime], { cwd: root, encoding: "utf8" })
    assert.ok(found.trim().length > 0, `the engine never names "${status}"`)
  }
  const rule = /fn is_terminal\s*\(\s*self\s*\)\s*->\s*bool\s*\{\s*matches!\(\s*self\s*,\s*(Self::[A-Z]\w*(?:\s*\|\s*Self::[A-Z]\w*)*)\s*,?\s*\)\s*\}/u.exec(enumSource)
  assert.ok(rule, "the canonical Rust terminal rule must be readable")
  const terminal = [...rule[1]!.matchAll(/Self::([A-Z]\w*)/gu)].map(([, variant]) => variants.get(variant!))
  assert.deepEqual(terminal, ["finished", "failed", "cancelled"], "the three native terminal states are stable")
  assert.deepEqual(
    contract.runStatuses.filter(status => hasCodevalancheAgentRunStatusCapability(status, "terminal")).sort(),
    [...terminal].sort(),
    "the running TypeScript table agrees for every native status",
  )

  const transitions = read(`${runtime}/runtime/transitions.rs`)
  assert.match(
    transitions,
    /fn ended\s*\(\s*state\s*:\s*&Value\s*\)\s*->\s*bool\s*\{\s*RunStatus::read\(\s*state\s*\)\s*\.is_some_and\(\s*RunStatus::is_terminal\s*\)\s*\}/u,
    "native transitions must use the canonical terminal rule",
  )
})
