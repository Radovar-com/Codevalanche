// Synthetic raw contract recordings. Sources and exact oracle extraction are in README.md.
import { writeFileSync } from "node:fs"
const line = value => `${JSON.stringify(value)}\n`
const chunk = value => ({ chunk: line(value) })
const request = (method, params = {}) => ({ request: { method, params } })
const update = value => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-1", update: value } })
const result = (id, value) => ({ jsonrpc: "2.0", id, result: value })
const opts = [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }]
const permission = (id, options, toolCall) => ({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: "session-1", ...(options !== undefined ? { options } : {}), ...(toolCall ? { toolCall } : {}) } })
const protocol = []
function recording(name, actions, assertions) { protocol.push({ name, input: { op: "protocol", runId: "run_dsh", actions }, ...(assertions ? { assertions } : {}) }) }
function approval(name, decision, options = opts, toolCall, id = 7) {
  recording(name, [chunk(permission(id, options, toolCall)), { decision }], { permissionCount: 1 })
}
recording("copied legacy FakeAcpChild handshake and committed text", [
  request("initialize", { protocolVersion: 1 }), chunk(result(1, { protocolVersion: 1 })),
  request("session/new", { cwd: "C:/fixture/workspace", mcpServers: [] }), chunk(result(2, { sessionId: "session-1" })),
  request("session/prompt", { sessionId: "session-1", prompt: [{ type: "text", text: "Inspect the workspace" }] }),
  chunk(update({ content: { text: "OK" } })), chunk(result(3, { stopReason: "end_turn" })),
], { assistantText: "OK", permissionCount: 0 })
const unicode = "Am găsit două probleme — rezolvate: ș, ț, î. 🦀"
recording("copied split UTF-8 regression extended to every byte", [...Buffer.from(line(update({ content: { text: unicode } })))].map(byte => ({ chunkBytes: [byte] })), { assistantText: unicode })
recording("diagnostic noise and opaque string response id do not complete numeric call", [
  request("initialize", {}), { chunk: '\nBooting upstream…\n{bad json}\n' },
  chunk({ jsonrpc: "2.0", id: "1", result: { wrong: true } }),
  chunk({ jsonrpc: "2.0", method: "vendor/notification", params: { text: "ignored" } }),
  chunk(result(1, { protocolVersion: 1, future: { opaque: [null, true, "🦀"] } })),
], { assistantText: "" })
recording("actual provider semantic evidence for tool call and update, redaction and explicit links", [
  request("session/prompt", { sessionId: "session-1" }),
  { chunk: line(update({ sessionUpdate: "tool_call", toolCallId: "call-✓", title: "Read fixture", kind: "read", rawInput: { path: "ANSWER.txt", token: "fixture-secret-value" }, links: ["https://github.com/example/fixture/issues/7"] })) + line(update({ sessionUpdate: "tool_call_update", toolCallId: "call-✓", status: "completed", content: [{ type: "text", text: "file read" }], rawOutput: { ok: true } })) + line(update({ content: { text: "TOKEN=getToken(); SECRET=settings.SECRET; API_KEY=process.env.TOKEN;" } })) + line(result(1, { stopReason: "end_turn" })) },
])
approval("copied hyphen one-time allow", "allow_once", [{ optionId: "allow-once", kind: "allow" }, { optionId: "reject-once", kind: "reject" }])
approval("copied deny selects reject_once", "deny")
approval("copied allow_session degrades to one-time", "allow_session", [{ optionId: "allow_always", kind: "allow_always" }, ...opts])
approval("copied absent once option never widens allow", "allow_once", [{ optionId: "allow_always", kind: "allow_always" }, opts[1]])
approval("copied deny may select standing reject", "deny", [opts[0], { optionId: "reject_always", kind: "reject_always" }])
approval("deny prefers later once over earlier standing refusal", "deny", [{ optionId: "reject_always", kind: "reject_always" }, { optionId: "deny-once", kind: "deny" }])
approval("legacy plain allow id fallback", "allow_once", [{ optionId: "allow" }, opts[1]])
approval("allow kind with opaque id does not match plain allow fallback", "allow_once", [{ optionId: "opaque-choice", kind: "allow" }, opts[1]])
recording("absent options cancel deny", [chunk(permission(7, undefined)), { decision: "deny" }], { permissionCount: 1 })
approval("empty options cancel allow_session", "allow_session", [])
approval("current TS contradictory option metadata behavior", "allow_once", [{ optionId: "allow_once", kind: "allow_always" }])
approval("copied resolver cancellation is denied", "throw")
approval("copied concrete input and paths reaches exact question", "deny", [opts[1]], { title: "Write two files", kind: "edit", rawInput: { content: "export const x = 1" }, locations: [{ path: "src/a.ts" }, { path: "src/b.ts" }] }, 17)
approval("copied preview bound of 2000 characters", "deny", [opts[1]], { title: "Write a large file", kind: "edit", rawInput: { content: `export const big = ${"one line of code; ".repeat(1000)}` } }, 19)
approval("Unicode preview bound uses JavaScript UTF-16 units", "deny", [opts[1]], { title: "Write Unicode file", kind: "write", rawInput: "🦀".repeat(1001), locations: ["fixture/unicode.txt"] }, "unicode-preview")
approval("string raw input, path variants and provider secret redaction", "allow_once", opts, { title: "Run fixture shell", kind: "BaSh", rawInput: "  echo TOKEN=fixture-literal-value  ", locations: ["fixture/one", { path: " fixture/two " }, { path: 3 }, "", null] }, "opaque/permission-ș")
approval("zero request id and unknown tool kind remain opaque", "deny", opts, { title: "Opaque action", kind: "provider.new_kind", rawInput: { x: [null, false, 0] } }, 0)
approval("untyped tool fields use existing defaults", "deny", opts, { title: 7, kind: false, rawInput: 0 })
recording("RPC failure settles call by normalized code", [request("session/prompt", {}), chunk({ jsonrpc: "2.0", id: 1, error: { code: 500, message: "fixture RPC failure TOKEN=fixture-value" } })])
for (const fail of ["deepseek_harness_child_exited", "deepseek_harness_child_failed", "deepseek_harness_cancelled"]) {
  recording(`copied ${fail} settles every pending call`, [request("initialize", {}), request("session/prompt", {}), { fail }])
}
recording("null result, empty content and partial terminal line keep exact semantics", [
  request("session/new", {}), chunk(update({ content: { text: "" } })), chunk(update({ content: { type: "image", data: "fixture" } })),
  chunk(result(1, null)), { chunk: line(update({ content: { text: "first" } })).trimEnd() }, { chunk: '\n{"jsonrpc":"2.0","method":"session/update","params":{"update":{"content":{"text":"unfinished"}}}}' },
], { assistantText: "first" })
recording("synchronous events precede resolved promise events within one chunk", [request("initialize", {}), { chunk: line(result(1, { protocolVersion: 1 })) + line(update({ content: { text: "after-result-frame" } })) }])

const overlay = { DSH_MODEL_API_KEY: "fn3b-test-engine-grant", DSH_MODEL_BASE_URL: "http://127.0.0.1:18763/v1", DSH_MODEL_ID: "fn3b-qwen3-0.6b", DSH_WORKSPACE_ROOT: "C:/fixture/workspace", DSH_SESSIONS_ROOT: "C:/fixture/sessions", DSH_PERMISSION_MODE: "workspace-write" }
const delta = added => JSON.stringify({ v: 1, added, original: {} })
const environment = []
function env(name, source, windows = true, custody = {}) { environment.push({ name, input: { op: "env", source, overlay, windows, custody } }) }
env("native variables retained and app runtime withheld", { PATH: "C:/fixture/bin", HOME: "C:/fixture/home", CUSTOM: "my value", GITHUB_TOKEN: "fixture-user-github", AWS_SECRET_ACCESS_KEY: "fixture-user-aws", CODEVALANCHE_SESSION_SECRET: "fixture-app", creator_legacy: "fixture-app", AI_USAGE_DIGEST_SECRET: "fixture-app", NEXT_PRIVATE_TEST: "fixture-app", __NEXT_PRIVATE_STANDALONE_CONFIG: "{}", NODE_OPTIONS: "--require app", CLAUDE_CODE_MESSAGING_TOKEN: "fixture-app", NODE_ENV: "development", PORT: "4455", EMPTY: "", OMITTED: null })
env("Windows canonical uppercase aliases win", { path: "first", Path: "second", PATH: "canonical", custom: "first", CUSTOM: "canonical", dsh_model_id: "ambient", dsh_model_api_key: "ambient" })
env("Windows first noncanonical alias retains insertion order", { pAtH: "first", Path: "second", cUsTom: "first", Custom: "second" })
env("POSIX aliases remain distinct under trusted overlay", { path: "lower", PATH: "/fixture/bin", dsh_model_id: "lower-user-model", DSH_MODEL_ID: "upper-ambient" }, false)
env("pending delta removes sidecar runtime and declared app credentials", { PATH: "fixture", NODE_ENV: "production", PORT: "3000", HOSTNAME: "app", OPENAI_API_KEY: "fixture-app-openai", ANTHROPIC_API_KEY: "fixture-user-anthropic", CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA: delta(["OPENAI_API_KEY"]) })
env("credential custody restores original user spelling and value", { PATH: "fixture", OPENAI_API_KEY: "fixture-app-openai", DSH_MODEL_API_KEY: "fixture-app-dsh", CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA: delta(["OPENAI_API_KEY", "DSH_MODEL_API_KEY"]) }, true, { OPENAI_API_KEY: { name: "OpenAi_Api_Key", value: "fixture-user-original" }, DSH_MODEL_API_KEY: { name: "dsh_model_api_key", value: "fixture-user-old-engine" } })
env("null custody withholds app credential", { OPENAI_API_KEY: "fixture-app-openai", CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA: delta(["OPENAI_API_KEY"]) }, true, { OPENAI_API_KEY: null })
env("unreadable delta retains native provider key but suppresses runtime", { OPENAI_API_KEY: "fixture-user-native", NODE_ENV: "sidecar", CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA: "{bad-json" })
env("wrong delta version does not establish app ownership", { OPENAI_API_KEY: "fixture-user-native", CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA: JSON.stringify({ v: 2, added: ["OPENAI_API_KEY"], original: {} }) })
env("POSIX exact-name credential ownership", { OPENAI_API_KEY: "fixture-app", openai_api_key: "fixture-user-lower", CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA: delta(["OPENAI_API_KEY"]) }, false)
env("Windows lower alias marker and credential ownership", { Openai_Api_Key: "fixture-app", codevalanche_desktop_shell_env_delta: delta(["openai_api_key"]) })
const corpus = { evidenceLevel: "existing_synthetic_fixtures_with_boundary_extensions", capturedProviderVersions: [], protocol, environment,
  models: [null, "", "creator-local:qwen3.8:27b", "grok-build:qwen3.8:27b", " creator-local: exact Tag ✓ ", "creator-local:", "creator-local:  ", "Creator-local:qwen", "lmstudio:qwen", "codex:gpt-5.6-sol", "qwen", "creator-local:namespace:model"],
  modes: [null, "", "ask", "plan", "edit", "auto", "full", "FULL", "workspace-write", "unknown"],
}
writeFileSync(new URL("./corpus.json", import.meta.url), `${JSON.stringify(corpus, null, 2)}\n`)
console.log(JSON.stringify({ protocol: protocol.length, environment: environment.length, models: corpus.models.length, modes: corpus.modes.length }))
