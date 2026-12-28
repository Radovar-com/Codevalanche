// Join the renderer subset to Rust's method table. The data column represents
// what the reader consumes (including bytes, HTTP status and SSE outcomes).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { AGENT_PREFIX as prefix } from "./workspace-routes-gen.mjs"

const root = new URL("../../", import.meta.url)
const readSource = file => readFileSync(new URL(file, root), "utf8").replace(/\r\n/g, "\n")
const output = new URL("lib/generated/contracts/agent-screen/index.ts", root)
const runtime = "desktop/native/rust/codevalanche-agent-runtime/src/"
const quote = JSON.stringify

function queueOutcome(source) {
  const definition = /pub struct QueuedSteerOutcome \{([^}]*)\}/.exec(source)?.[1]
  const reply = /impl QueuedSteerOutcome \{\s*pub fn route_body[^{}]+\{\s*json!\(QueuedSteerReply \{([^}]+)\}\)/.exec(source)?.[1]
  const receipt = /#\[serde\(rename_all = "camelCase"\)\]\s*pub struct QueuedSteerReply \{([^}]*)\}/.exec(source)?.[1]
  if (!definition || !reply || !receipt) throw new Error("Missing queued steer result")
  const members = text => new Map([...text.matchAll(/pub (\w+): ([^,]+),/g)].map(([, field, type]) => [field, type]))
  const types = members(definition), written = members(receipt)
  const scalar = new Map([["String", "string"], ["Option<String>", "string | null"], ["Value", "unknown"]])
  const fields = reply.trim().split("\n").map(line => {
    const member = /^\s*(\w+): self\.(\w+)(.*),$/.exec(line)
    if (!member || !types.has(member[2])) throw new Error("Unsupported queued steer expression " + line)
    const [, name, key, expression] = member
    const comparison = /^(?: == "\w+")(?: \|\| self\.\w+ == "\w+")*$/.test(expression)
    const field = types.get(key)
    const scalarType = field === "Value" && key === "snapshot" ? 'AgentScreenSources["snapshot"]' : scalar.get(field)
    const type = comparison ? "boolean" : !expression && scalarType
    if (written.get(name) !== (comparison ? "bool" : field)) throw new Error("Unknown queued steer type " + line)
    if (!type) throw new Error("Unknown queued steer type " + line)
    return quote(name.replace(/_(\w)/g, (_, letter) => letter.toUpperCase())) + ": " + type
  })
  if (fields.length !== written.size) throw new Error("Unsupported queued steer receipt")
  return "{ " + fields.join("; ") + " }"
}

function pinnedShape(value) {
  if (["number", "string", "boolean", "null"].includes(value)) return value
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Unsupported attachment shape")
  return "{ " + Object.entries(value).map(([field, item]) => quote(field) + ": " + pinnedShape(item)).join("; ") + " }"
}

export function generateAgentScreen(read = readSource) {
  const { routes } = JSON.parse(read("contracts/workspace_routes.json"))
  const { operations } = JSON.parse(read(runtime + "http/message_contract.json"))
  const shapes = JSON.parse(read("contracts/workspace_route_shapes/agent.json"))
  const paths = new Set(routes.filter(route => route.path.startsWith(prefix)).map(route => route.path))
  const expected = new Map()
  for (const [id, op] of Object.entries(operations)) {
    const path = op.path.replace("{runId}", ":param")
    if (paths.has(path)) expected.set(op.method + " " + path, id)
  }
  // These four operations live outside the message protocol.
  for (const [tail, id] of [
    ["live/stream", "live.stream"], ["runs/:param/events/detail", "runs.events.detail"],
    ["runs/:param/steps", "runs.steps"], ["runs/:param/subagents", "runs.subagents"],
  ]) expected.set((id === "runs.subagents" ? "POST " : "GET ") + prefix + tail, id)

  const native = new Set()
  const bindings = read(runtime + "http/bindings.rs")
  for (const [, pattern, methods] of bindings.matchAll(/RouteDefinition\s*\{\s*path: "([^"]+)",\s*methods: &\[([^\]]*)\]/g)) {
    const path = pattern.replace("[runId]", ":param")
    if (!paths.has(path)) continue
    for (const [, method] of methods.matchAll(/\("([A-Z]+)",/g)) {
      const key = method + " " + path
      if (native.has(key) || !expected.has(key)) throw new Error("Unexpected native operation " + key)
      native.add(key)
    }
  }
  for (const key of expected.keys()) if (!native.has(key)) throw new Error("Missing native operation " + key)
  for (const path of paths) {
    if (![...native].some(key => key.endsWith(" " + path))) throw new Error("Unbound agent path " + path)
  }

  const supplemental = {
    "runs.list": ["json"],
    "runs.queuedSteer": ["json", queueOutcome(read(runtime + "runtime/queued_steer.rs"))],
    "runs.events.detail": ["json"],
    "runs.steps": ["json"],
    "runs.subagents": ["status"],
    "live.stream": ["sse-frame"],
    "runs.observe": ["sse-outcome"],
    "runs.execute.stream": ["sse-final"],
    "chatAttachments.read": ["bytes", "Uint8Array"],
    "chatAttachments.upload": ["json", pinnedShape(shapes["POST " + operations["chatAttachments.upload"].path].body)],
  }
  const lines = [...native].sort().map(key => {
    const id = expected.get(key)
    const [method, path] = key.split(" ")
    const owner = supplemental[id] ?? (operations[id]?.response && ["json", "AgentMessageResponses[" + quote(id) + "]"])
    if (!owner) throw new Error("No response owner for " + key)
    const [channel, data = "AgentScreenSources[" + quote(id) + "]"] = owner
    return "  " + quote(id) + ": { method: " + quote(method) + "; path: " + quote(path) +
      "; channel: " + quote(channel) + "; data: " + data + " }"
  })
  return [
    "// Generated by scripts/contracts/generate-agent-screen.mjs. Data is the screen read, not a universal success envelope.",
    '// The agent supplies its message and reader types through module augmentation.',
    'export interface AgentScreenSources { "runs.subagents": Response["ok"] }',
    'type AgentMessageResponses = AgentScreenSources["messages"]',
    "", "export type AgentScreenReads = {", ...lines, "}", "",
    'export type AgentScreenData<K extends keyof AgentScreenReads> = AgentScreenReads[K]["data"]', "",
  ].join("\n")
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const generated = generateAgentScreen()
  if (process.argv.includes("--check")) {
    if (readFileSync(output, "utf8").replace(/\r\n/g, "\n") !== generated) throw new Error("Regenerate agent screen types")
  } else {
    mkdirSync(new URL(".", output), { recursive: true })
    writeFileSync(output, generated)
  }
}
