import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { gunzipSync, gzipSync } from "node:zlib"
import type { CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { foldCodevalancheAgentRunSteps } from "../../lib/agent/codevalancheAgentRunSteps.ts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { collectCorpusSources } from "./corpus-sources.mts"
import { generateConversations, type Conversation } from "./conversations.mts"
export { collectCorpusSources, generateConversations }
export type { Conversation }
export const BASELINE = "public-root"
export function publicRootCommit(): string {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim()
  if (git("rev-parse","--is-shallow-repository") !== "false") throw new Error("full_public_history_required")
  const commit = git("rev-list","--max-parents=0","--first-parent","HEAD")
  if (!/^[0-9a-f]{40}$/u.test(commit)) throw new Error("invalid_public_root")
  return commit
}
export const DEFAULT_BANK = fileURLToPath(new URL("./bank", import.meta.url))
/** Journals the repository tests feed the chat owner: covers the event kinds the semi-synthetic bank never generates. */
export const TEST_DERIVED_BANK = fileURLToPath(new URL("./bank-tests", import.meta.url))
const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)))
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
export type Reference = { seq: number; state: string; projection: string; steps: string }
type Manifest = { format: "astra123.chat-replay.v1"; baseline: string; oracleLibTree?: string; conversations: { id: string; provider: string; provenance: string; conversationSha256: string; referenceSha256: string; prefixes: number; referenceOrigin?: string }[] }
function child(bank: string, name: string): string {
  if (path.basename(name) !== name || name === "." || name === "..") throw new Error("bank_path")
  const root = realpathSync(bank)
  const file = path.join(root, name)
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) throw new Error("bank_symlink")
  return file
}
function manifest(bank: string): Manifest {
  if (!existsSync(bank)) return { format: "astra123.chat-replay.v1", baseline: BASELINE, conversations: [] }
  const file = child(bank, "manifest.json")
  if (!existsSync(file)) {
    if (readdirSync(bank).length) throw new Error("bank_manifest_missing")
    return { format: "astra123.chat-replay.v1", baseline: BASELINE, conversations: [] }
  }
  const value = JSON.parse(readFileSync(file, "utf8"))
  if (value.format !== "astra123.chat-replay.v1" || value.baseline !== BASELINE || !Array.isArray(value.conversations)) throw new Error("bank_manifest_invalid")
  return value
}
export function readBank(bank = DEFAULT_BANK): Conversation[] {
  return manifest(bank).conversations.map(entry => {
    const bytes = readFileSync(child(bank, `${entry.id}.json.gz`))
    if (sha(bytes) !== entry.conversationSha256) throw new Error(`conversation_digest:${entry.id}`)
    const value = JSON.parse(gunzipSync(bytes).toString("utf8")) as Conversation
    if (value.id !== entry.id) throw new Error("conversation_identity")
    return value
  })
}
const ENGINE = ["--quiet", "--locked", "-p", "codevalanche-agent-runtime", "--example", "chat_replay_states"], ENGINE_DIRECTORY = path.join(ROOT, "desktop/native/rust")
/** Builds the engine program ahead of time, so a missing toolchain shows before a turn is paid for, not after. */
export function prepareEngine(): void {
  const built = spawnSync("cargo", ["build", ...ENGINE], { cwd: ENGINE_DIRECTORY, encoding: "utf8", windowsHide: true })
  if (built.error || built.status !== 0) throw new Error(`engine_unavailable:${built.stderr ?? built.error}`)
}
/** The state after every event of each conversation, read by the engine itself (codevalanche-agent-runtime/examples/chat_replay_states.rs). */
function engineStates(conversations: readonly Conversation[]): unknown[][] {
  const answer = spawnSync("cargo", ["run", ...ENGINE], {
    cwd: ENGINE_DIRECTORY, encoding: "utf8", windowsHide: true, maxBuffer: 1024 ** 3,
    input: conversations.map(item => JSON.stringify(item.events) + "\n").join(""),
  })
  if (answer.error || answer.status !== 0) throw new Error(`engine_unavailable:${answer.stderr ?? answer.error}`)
  const rows = answer.stdout.trimEnd().split("\n").map(line => JSON.parse(line) as { states?: unknown[]; error?: string })
  if (rows.length !== conversations.length) throw new Error("engine_answer_count")
  return rows.map(({ states, error }, index) => {
    if (!states || states.length !== conversations[index]!.events.length) throw new Error(`engine_refused:${conversations[index]!.id}:${error}`)
    return states.map(inReferenceKeyOrder)
  })
}
/** The references hash JSON text in which a tool call says `cancelPolicy` right after `status`. The order of keys carries no meaning. */
function inReferenceKeyOrder(value: unknown): unknown {
  const state = value as { toolCalls?: Record<string, unknown>[] }
  for (const call of state.toolCalls ?? []) {
    if (!("cancelPolicy" in call)) continue
    const entries = Object.entries(call).filter(([key]) => key !== "cancelPolicy")
    entries.splice(entries.findIndex(([key]) => key === "status") + 1, 0, ["cancelPolicy", call.cancelPolicy])
    for (const key of Object.keys(call)) delete call[key]
    Object.assign(call, Object.fromEntries(entries))
  }
  return state
}
/** Older records also hold `runOs`, a view that no screen has shown since the engine moved to Rust. They stay as recorded. */
function recordedReference(bytes: Buffer): Reference[] {
  return (JSON.parse(bytes.toString("utf8")) as (Reference & { runOs?: string })[]).map(({ runOs: _retired, ...row }) => row)
}
type Built = { state: unknown; projection: unknown; steps: unknown }
const reference = (seq: number, value: Built): Reference => ({ seq, state: sha(JSON.stringify(value.state)), projection: sha(JSON.stringify(value.projection)), steps: sha(JSON.stringify(value.steps)) })
function referencesFor(conversations: readonly Conversation[]): Reference[][] {
  const states = engineStates(conversations)
  return conversations.map((conversation, index) => conversation.events.map((event, at) => {
    const events = conversation.events.slice(0, at + 1), state = states[index]![at] as CodevalancheAgentRunState
    return reference(event.seq, { state, projection: buildCodevalancheAgentStudioProjection({ state, events }), steps: foldCodevalancheAgentRunSteps(events, { workspaceRoot: "/fixture" }) })
  }))
}
/** The first public commit answered with its own TypeScript reducer; that checkout still has it. */
async function oracleReferencesFor(conversation: Conversation, oracleRoot: string): Promise<Reference[]> {
  const load = (file: string) => import(pathToFileURL(path.join(oracleRoot, "lib/agent", file)).href)
  const [reducer, projection, steps] = await Promise.all([
    load("codevalancheAgentRunStateReducer.ts"), load("codevalancheAgentStudioProjection.ts"), load("codevalancheAgentRunSteps.ts"),
  ])
  return conversation.events.map((event, at) => {
    const events = conversation.events.slice(0, at + 1), state = reducer.replayCodevalancheAgentRunState(events)
    return reference(event.seq, { state, projection: projection.buildCodevalancheAgentStudioProjection({ state, events }), steps: steps.foldCodevalancheAgentRunSteps(events, { workspaceRoot: "/fixture" }) })
  })
}
export async function writeBank(bank: string, conversations: Conversation[], options: { captureReferences: boolean; oracleRoot?: string }): Promise<void> {
  if (!options.captureReferences) throw new Error("explicit_reference_capture_required")
  mkdirSync(bank, { recursive: true })
  const data = manifest(bank)
  if (options.oracleRoot) data.oracleLibTree = verifyOracleRoot(options.oracleRoot)
  for (const conversation of conversations) {
    if (!/^[a-z][a-z0-9-]+$/u.test(conversation.id)) throw new Error("conversation_id")
    if (data.conversations.some(entry => entry.id === conversation.id)) throw new Error("duplicate_conversation")
    const bytes = gzipSync(JSON.stringify(conversation), { level: 9 })
    const reference = JSON.stringify(options.oracleRoot ? await oracleReferencesFor(conversation, options.oracleRoot) : referencesFor([conversation])[0])
    const file = child(bank, `${conversation.id}.json.gz`)
    const refFile = child(bank, `${conversation.id}.reference.json`)
    if (existsSync(file) || existsSync(refFile)) throw new Error("bank_orphan_collision")
    writeFileSync(file, bytes, { flag: "wx", mode: 0o600 })
    writeFileSync(refFile, reference + "\n", { flag: "wx", mode: 0o600 })
    data.conversations.push({ id: conversation.id, provider: conversation.provider, provenance: conversation.provenance, conversationSha256: sha(bytes), referenceSha256: sha(reference + "\n"), prefixes: conversation.events.length, referenceOrigin: options.oracleRoot ? `baseline:${BASELINE}` : "current-product-at-recording" })
  }
  writeFileSync(child(bank, "manifest.json"), JSON.stringify(data, null, 2) + "\n", { mode: 0o600 })
}
/** Verification never refreshes expected values. Any changed prefix fails closed. */
export async function verifyBank(bank = DEFAULT_BANK): Promise<{ conversations: number; prefixes: number; real: number; semiSynthetic: number; testDerived: number }> {
  const data = manifest(bank)
  const entries = readBank(bank)
  const references = referencesFor(entries)
  let prefixes = 0
  for (const [index, conversation] of entries.entries()) {
    const entry = data.conversations[index]
    const bytes = readFileSync(child(bank, `${conversation.id}.reference.json`))
    if (sha(bytes) !== entry.referenceSha256) throw new Error(`reference_digest:${conversation.id}`)
    assert.deepEqual(references[index], recordedReference(bytes), `replay_changed:${conversation.id}`)
    prefixes += conversation.events.length
  }
  return { conversations: entries.length, prefixes, real: entries.filter(entry => entry.provenance === "recorded-anonymized").length, semiSynthetic: entries.filter(entry => entry.provenance === "semi-synthetic").length, testDerived: entries.filter(entry => entry.provenance === "test-derived").length }
}
/** Verifies every archived lib blob, before any baseline reference is written. */
export function verifyOracleRoot(root: string): string {
  const commit = publicRootCommit()
  const tree = execFileSync("git", ["ls-tree", "-r", commit, "lib"], { cwd: ROOT, encoding: "utf8" })
  for (const line of tree.trim().split("\n")) {
    const [metadata, file] = line.split("\t")
    const expected = metadata.split(" ")[2]
    const target = path.join(root, file)
    if (!existsSync(target) || lstatSync(target).isSymbolicLink()) throw new Error(`oracle_source_mismatch:${file}`)
    const bytes = readFileSync(target)
    const actual = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
    if (actual !== expected) throw new Error(`oracle_source_mismatch:${file}`)
  }
  return execFileSync("git", ["rev-parse", `${commit}:lib`], { cwd: ROOT, encoding: "utf8" }).trim()
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command = "verify", bank = DEFAULT_BANK] = process.argv.slice(2)
  if (command === "verify") console.log(JSON.stringify(await verifyBank(bank)))
  else if (command === "generate") {
    if (existsSync(path.join(bank, "manifest.json"))) throw new Error("refusing_to_overwrite_bank")
    const oracleRoot = process.env.ASTRA123_ORACLE_ROOT
    if (!oracleRoot) throw new Error("ASTRA123_ORACLE_ROOT_required_for_baseline_capture")
    verifyOracleRoot(oracleRoot)
    const sources = collectCorpusSources()
    mkdirSync(bank, { recursive: true })
    writeFileSync(path.join(bank, "sources.json"), JSON.stringify(sources.map(({ frames, reconstructed, ...source }) => ({ ...source, frames: frames.map(({ line, value }) => ({ line, sha256: sha(JSON.stringify(value)) })), reconstructed: reconstructed.map(({ line, value }) => ({ line, sha256: sha(JSON.stringify(value)) })) })), null, 2) + "\n")
    // A source inventory is allowed before the first manifest is created.
    writeFileSync(path.join(bank, "manifest.json"), JSON.stringify({ format: "astra123.chat-replay.v1", baseline: BASELINE, conversations: [] }))
    await writeBank(bank, generateConversations(sources), { captureReferences: true, oracleRoot })
    console.log(JSON.stringify({ conversations: manifest(bank).conversations.length, sources: sources.length, provenance: "semi-synthetic", baseline: BASELINE }))
  } else if (command === "import-tests") {
    // Journals captured from the repository's own tests; references come from the baseline lib only.
    const [, , input] = process.argv.slice(2)
    if (!input) throw new Error("usage: replay-bank.mts import-tests <empty-bank> <conversations.json>")
    if (existsSync(path.join(bank, "manifest.json"))) throw new Error("refusing_to_overwrite_bank")
    const oracleRoot = process.env.ASTRA123_ORACLE_ROOT
    if (!oracleRoot) throw new Error("ASTRA123_ORACLE_ROOT_required_for_baseline_capture")
    const conversations = JSON.parse(readFileSync(input, "utf8")) as Conversation[]
    if (!conversations.every(item => item.provenance === "test-derived")) throw new Error("test_derived_provenance_required")
    await writeBank(bank, conversations, { captureReferences: true, oracleRoot })
    console.log(JSON.stringify({ conversations: manifest(bank).conversations.length, provenance: "test-derived", baseline: BASELINE }))
  } else throw new Error("usage: replay-bank.mts verify [bank] | generate [empty-bank] | import-tests <empty-bank> <conversations.json>")
}
