// L5h: the Codex local home made WITHOUT a conversation's continuity (a
// throwaway directory the run removes), for
// desktop/native/rust/codevalanche-agent-runtime/src/provider_routes/codex_managed.rs.
// Runs Node's real `createCodevalancheCodexLocalEngineHome` with no
// `continuity` over synthetic scratch folders and tokens. Nothing real is
// read. Writes tests/fixtures/fn3-agent-runtime/codex-temp-home-node.json.
//
//   FN3_TEST_ROOT=<empty folder> node scripts/fn3/codex-temp-home-oracle.mts
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { register } from "node:module"

assert.equal(process.version, "v24.18.1")
const shim = "import {mkdir,writeFile} from 'node:fs/promises'; import {dirname} from 'node:path'; export const writeFileAtomic=async(p,c)=>{await mkdir(dirname(p),{recursive:true});await writeFile(p,c)}"
const hook = `export async function resolve(s,c,n){ if(s.endsWith('workspaceAtomicWrite.ts')) return {url:'data:text/javascript,'+encodeURIComponent(${JSON.stringify(shim)}),shortCircuit:true}; return n(s,c) }`
register("data:text/javascript," + encodeURIComponent(hook))
const root = path.resolve(import.meta.dirname, "../..")
const out = path.join(root, "tests/fixtures/fn3-agent-runtime/codex-temp-home-node.json")
const scratch = fs.mkdtempSync(path.join(process.env.FN3_TEST_ROOT || os.tmpdir(), "codex-temp-home-oracle-"))
const sandboxHome = path.join(scratch, "home")
fs.mkdirSync(sandboxHome, { recursive: true })
Object.assign(process.env, { HOME: sandboxHome, USERPROFILE: sandboxHome, APPDATA: sandboxHome, LOCALAPPDATA: sandboxHome })
for (const key of Object.keys(process.env)) if (/^(CODEVALANCHE_|CREATOR_|CODEX_|CLAUDE_|ANTHROPIC_|OPENAI_)/u.test(key)) delete process.env[key]
const home = await import(path.join(root, "lib/desktop/local-models/codexCliLocalEngineHome.ts"))

const TOKEN = "synthetic-engine-token-0005"
const LEASE = "synthetic-lease-token-0005"
const ACQ = "0f0e0d0c-0b0a-4908-8706-050403020100"
const BINDING = Object.freeze({ engineGeneration: 3, modelGeneration: 7, planVersion: "a".repeat(64), contextWindowTokens: 8192 })
const ROUND_ID = createHash("sha256").update("run-0005").digest("hex")
const TAG = "deepseek-r1:14b"
const BASE = "http://127.0.0.1:11540"
const ROUND = { contract: "v1", acquisitionId: ACQ, leaseToken: LEASE, binding: BINDING, roundId: ROUND_ID, modelTag: TAG }
const tempRoot = path.join(scratch, "tmp-root")
fs.mkdirSync(tempRoot, { recursive: true })
const scrub = (text: string) => text.split(tempRoot).join("<root>").replace(/codevalanche-codex-local-[A-Za-z0-9]{6}/gu, "codevalanche-codex-local-<id>")
// A catalog's digest and size stand for its bytes (the home oracle keeps one whole).
const readTree = (dir: string) => Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).sort((a, b) => (a.name < b.name ? -1 : 1))
  .map((e) => {
    const text = fs.readFileSync(path.join(dir, e.name), "utf8")
    return [e.name.replace(/-[0-9a-f]{64}\.json$/u, "-<sha>.json"), e.name.startsWith("local-model-catalog") ? { sha256: createHash("sha256").update(text).digest("hex"), bytes: Buffer.byteLength(text) } : scrub(text)]
  }))
const errorOf = (error: unknown) => ({ code: (error as any).code ?? (error as Error).message, message: scrub(String((error as Error).message)) })

const inputs: Array<[string, Record<string, unknown>]> = [
  ["unbound", { baseUrl: BASE, token: TOKEN, modelTag: TAG, modelContextWindow: 8192, rootDir: tempRoot }],
  ["unbound-padded", { baseUrl: BASE + "/v1/", token: ` ${TOKEN} `, modelTag: ` ${TAG} `, modelContextWindow: 32768, rootDir: tempRoot }],
  ["unbound-no-window", { baseUrl: BASE, token: TOKEN, modelTag: "gpt-5.5", rootDir: tempRoot }],
  ["binding", { baseUrl: BASE, token: TOKEN, modelTag: TAG, modelContextWindow: 8192, instanceBinding: BINDING, managedRunId: ROUND_ID, rootDir: tempRoot }],
  ["round", { baseUrl: BASE, token: TOKEN, modelTag: TAG, modelContextWindow: 8192, instanceBinding: BINDING, managedRunId: ROUND_ID, roundRequestAuthority: ROUND, rootDir: tempRoot }],
]
const made: unknown[] = []
for (const [name, input] of inputs) {
  const created = await home.createCodevalancheCodexLocalEngineHome(input as any)
  const mode = (fs.statSync(created.home).mode & 0o777).toString(8)
  const parent = path.dirname(created.home)
  const entry = {
    name, input: JSON.parse(scrub(JSON.stringify(input))), parent: scrub(parent), leaf: scrub(path.basename(created.home)), mode,
    env: created.env, nativeThreadConfig: created.nativeThreadConfig ?? null, files: readTree(created.home),
  }
  await created.dispose()
  made.push({ ...entry, existsAfterDispose: fs.existsSync(created.home) })
}
// A root that is not absolute falls back to the system temp directory; only the shape is kept.
const fallback = await home.createCodevalancheCodexLocalEngineHome({ baseUrl: BASE, token: TOKEN, modelTag: TAG, rootDir: "relative" } as any)
const fallbackParentIsTmp = path.dirname(fallback.home) === os.tmpdir()
await fallback.dispose()
// A root that does not exist cannot hold a home.
const errors: unknown[] = []
try { await home.createCodevalancheCodexLocalEngineHome({ baseUrl: BASE, token: TOKEN, modelTag: TAG, rootDir: path.join(scratch, "missing") } as any); errors.push({ name: "missing-root", error: null }) }
catch (error) { errors.push({ name: "missing-root", ...errorOf(error), message: String((error as Error).message).replace(/ENOENT: no such file or directory, mkdtemp '[^']*'/u, "ENOENT mkdtemp") }) }

const body = JSON.stringify({ source: "actual incumbent code: codexCliLocalEngineHome.ts (no continuity)", tokens: { engine: TOKEN, lease: LEASE }, roundId: ROUND_ID, made, fallbackParentIsTmp, errors }, null, 2) + "\n"
fs.writeFileSync(out, body)
fs.rmSync(scratch, { recursive: true, force: true })
console.log(`wrote ${path.relative(root, out)} (${body.length} bytes)`)
