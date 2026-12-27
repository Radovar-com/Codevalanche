// Read-only structural evidence. This command never credits a TS type,
// address or successful fixture as proof of a complete wire contract.
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { agent, engine, httpFiles, httpRegistry, key, need, normalized, runtime } from "./operation-inventory-http.mjs"
import { generatedClient, linkPilot, pilotFiles } from "./operation-inventory-pilot.mjs"
import { verifyActionConsumer, verifyActionProjection } from "./operation-inventory-actions.mjs"
import { sameSet, tauriFiles, tauriRegistry } from "./operation-inventory-tauri.mjs"

const catalog = "contracts/workspace_routes.json", shapeDir = "contracts/workspace_route_shapes/"
const projected = "lib/generated/contracts/", uiPaths = projected + "workspace-routes/index.ts"
const messages = runtime + "http/message_contract.json", declarations = projected + "agent-message/index.ts"
const responses = "lib/agent/codevalancheAgentMessage.generated.ts", screens = projected + "agent-screen/index.ts"
const doc = "contracts/agent-actions.json", client = "lib/agent/codevalancheAgentProtocolClient.ts"
const actionNames = { "runs.approve": "approveRun", "runs.cancel": "cancelRun", "runs.question": "answerQuestion" }
const fixed = new Set([catalog, messages, uiPaths, declarations, responses, screens, doc,
  ...httpFiles, ...pilotFiles, ...tauriFiles, ...["approve", "question", "cancel", "mod", "action_routes"].map(name => runtime + "http/runs/" + name + ".rs")])
const sorted = rows => [...rows].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
const cleanText = value => value.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
const knownShape = path => path.startsWith(shapeDir) && path.endsWith(".json")

// For archived measurements read only Git blobs at the requested identity.
// Without --commit use the actual working files, including uncommitted edits.
export function snapshot(root, commit = null) {
  const sources = new Map()
  if (!commit) {
    for (const file of [...fixed, ...readdirSync(resolve(root, shapeDir)).sort().map(f => shapeDir + f).filter(knownShape)]) {
      if (existsSync(resolve(root, file))) sources.set(file, cleanText(readFileSync(resolve(root, file), "utf8")))
    }
    return sources
  }
  need(/^[0-9a-f]{40}$/.test(commit), "Use a full Git commit")
  const git = (args, input) => execFileSync("git", ["--no-optional-locks", ...args], { cwd: root, windowsHide: true, input, maxBuffer: 32 * 1024 * 1024 })
  need(git(["rev-parse", "--verify", commit + "^{commit}"]).toString().trim() === commit, "Expected an exact commit")
  const tree = git(["ls-tree", "-r", "-z", commit, "--", "app", "contracts", "desktop", "lib", "web-remote/textDelta.mjs", "web-remote/ui/WebRemoteApp.tsx"]).toString().split("\0")
  const files = tree.map(row => /^100\d+ blob ([\da-f]+)\t(.+)$/.exec(row)).filter(m => m && (fixed.has(m[2]) || knownShape(m[2])))
  const batch = git(["cat-file", "--batch"], files.map(m => m[1] + "\n").join(""))
  let start = 0
  for (const [, oid, path] of files) {
    const end = batch.indexOf(10, start)
    const [sha, type, length] = batch.toString("utf8", start, end).split(" ")
    need(sha === oid && end >= start && type === "blob" && /^\d+$/.test(length), "Git blob mismatch " + path)
    start = end + 1
    sources.set(path, cleanText(batch.toString("utf8", start, start + Number(length))))
    start += Number(length)
    need(batch[start++] === 10, "Truncated source " + path)
  }
  need(start === batch.length, "Unused source bytes")
  return sources
}

function joinCatalog(read, operations) {
  const paths = JSON.parse(read(catalog)).routes
  const listing = need(/const CODEVALANCHE_ROUTES = \[([\s\S]*?)\] as const/.exec(read(uiPaths)), uiPaths)[1]
  const generated = [...listing.matchAll(/"([^"]+)"/g)].map(m => m[1])
  sameSet(paths.map(row => row.path), generated, "Rust address catalog vs Studio")
  for (const { path, params, rust } of paths) {
    need(normalized(path) === path && params === (path.match(/:param/g) || []).length && rust.endsWith(".rs"), "Catalog shape " + path)
    const matches = [...operations.values()].filter(row => row.path === path)
    need(matches.length, "Catalog URL without parsed Rust methods " + path)
    for (const row of matches) row.catalog = rust
  }
  return paths.length
}

function joinMessages(read, operations, contracts) {
  const section = need(/export const agentMessageRoutes = \{([\s\S]*?)\} as const/.exec(read(declarations)), "Message routes")[1]
  const routes = [...section.matchAll(/^\s*"([^"]+)": \{ method: "(\w+)", path: (.+) \},$/gm)]
  sameSet(Object.keys(contracts), routes.map(m => m[1]), "Message operation names")
  for (const [, name, method, expr] of routes) {
    const definition = contracts[name], id = key(definition.method, definition.path)
    const path = expr.replace(/^\(\w+: string\) => /, "").replace(/encodeURIComponent\(\w+\)/g, '":param"')
      .split(" + ").map(value => JSON.parse(value)).join("")
    need(id === key(method, path), "Wrong generated method or URL " + name)
    const row = need(operations.get(id), "No native binding for " + id)
    need(!row.message, "Multiple names bound to " + id)
    const typeMarker = '\n  "' + name + '":'
    row.message = {
      name, requestType: read(declarations).split("export type AgentMessageRequests = {")[1]?.split("\n}")[0].includes(typeMarker) ?? false,
      responseType: read(responses).includes(typeMarker),
      nativeRequestSchema: definition.nativeSchema ?? null, sse: Object.keys(definition.sse ?? {}).sort(),
    }
  }
  const sse = need(/export const agentMessageSse = \{([\s\S]*?)\} as const/.exec(read(declarations)), "Message streams")[1]
  const streams = [...sse.matchAll(/^  "([^"]+)": (\{[^\n]+\}),$/gm)]
  sameSet(Object.keys(contracts).filter(name => contracts[name].sse), streams.map(m => m[1]), "Message stream names")
  for (const [, name, data] of streams) {
    const frames = JSON.parse(data)
    sameSet(Object.keys(contracts[name].sse), Object.keys(frames), "Missing stream event " + name)
    need(Object.entries(frames).every(([member, actual]) => member === actual), "Changed stream event " + name)
  }
  const screenSource = read(screens)
  const list = [...screenSource.matchAll(/^  "([^"]+)": \{ method: "(\w+)"; path: "([^"]+)"; channel: "([^"]+)"; data: (.+) \}$/gm)]
  need(list.length && list.length === (screenSource.match(/^  "/gm) || []).length, "Unparsed AgentScreenReads entry")
  const ids = list.map(([, , method, path]) => key(method, path))
  const expected = [...operations.values()].filter(row => row.path.startsWith(agent) && row.catalog).map(row => row.id)
  sameSet(expected, ids, "Renderer agent method pairs")
  need(new Set(list.map(m => m[1])).size === list.length, "Duplicate AgentScreenReads name")
  for (const [, name, method, path, channel, type] of list) {
    const row = operations.get(key(method, path))
    if (channel.startsWith("sse-")) need(row.message?.sse.length || name === "live.stream", "Missing stream definition " + name)
    need(!row.message || row.message.name === name, "Inconsistent response owner " + name)
    if (type.startsWith("AgentMessageResponses")) need(type === 'AgentMessageResponses["' + name + '"]' && row.message?.responseType, "Wrong response type " + name)
    row.screen = { name, channel, source: type.includes("import(") ? "manual-import" :
      type.includes("unknown") ? "opaque-member" : type.startsWith("AgentMessageResponses") ? "message-projection" : "other-projection" }
  }
}

function joinShapes(sources, read, operations) {
  const files = [...sources.keys()].filter(knownShape).sort()
  need(files.length, "Empty shapes directory")
  for (const file of files) {
    const entries = Object.entries(JSON.parse(read(file)))
    need(entries.length, "Empty shape file " + file)
    for (const [id, shape] of entries) {
      const row = need(operations.get(id), "Unbound fixture " + id)
      need(Number.isInteger(shape.status), "Invalid fixture " + id)
      ;(row.fixtures ??= []).push({ file, status: shape.status })
    }
  }
}

const ownerFields = ["id", "tag", "owner", "method", "path", "native", "action"]
const nativeEvidenceSource = "CV_AGENT_ACTIONS_WIRE"
const nonEmptyText = value => typeof value === "string" && value.length > 0 && value.trim() === value

export function verifyActionOwnerEvidence(evidence, actions, operations = null) {
  need(evidence && typeof evidence === "object" && !Array.isArray(evidence), "Missing native action owner evidence")
  need(evidence.source === nativeEvidenceSource, "Unconfirmed native action evidence source")
  need(evidence.operations && typeof evidence.operations === "object" && !Array.isArray(evidence.operations),
    "Missing native action operations")
  sameSet(Object.keys(actionNames), Object.keys(evidence.operations), "Native action operations")
  need(isDeepStrictEqual(evidence.operations, actions), "Native action export differs from action document")
  need(Array.isArray(evidence.actionOwners), "Missing native action owners")
  need(evidence.actionOwners.length === Object.keys(actionNames).length, "Native action owner count mismatch")
  const byId = new Map()
  const seenTags = new Set(), seenOwners = new Set(), seenRoutes = new Set()
  for (const entry of evidence.actionOwners) {
    need(entry && typeof entry === "object" && !Array.isArray(entry), "Invalid native action owner entry")
    sameSet(Object.keys(entry), ownerFields, "Incomplete native action owner")
    for (const field of ownerFields) need(nonEmptyText(entry[field]), "Empty native action owner field " + field)
    need(Object.hasOwn(actionNames, entry.id), "Unknown native action owner " + entry.id)
    const expectedOwner = entry.id.split(".")[1]
    need(entry.owner === expectedOwner, "Mismatched native action owner " + entry.id)
    need(entry.tag === entry.owner.toUpperCase(), "Mismatched native action tag " + entry.id)
    const declared = actions[entry.id]
    need(entry.method === declared.method, "Mismatched native action method " + entry.id)
    need(entry.path === declared.path, "Mismatched native action path " + entry.id)
    need(entry.native === declared.path.replace("{runId}", "[runId]") && normalized(entry.native) === normalized(entry.path),
      "Mismatched native action route " + entry.id)
    need(entry.action === declared.action, "Mismatched native action scope " + entry.id)
    const routeKey = key(entry.method, entry.path)
    need(!byId.has(entry.id), "Duplicate native action owner " + entry.id)
    need(!seenTags.has(entry.tag), "Duplicate native action tag " + entry.tag)
    need(!seenOwners.has(entry.owner), "Duplicate native action owner name " + entry.owner)
    need(!seenRoutes.has(routeKey), "Duplicate native action owner route " + routeKey)
    if (operations) {
      const row = need(operations.get(routeKey), "Unregistered native action owner " + entry.id)
      need(row.pilot === "actions", "Non-action native owner route " + entry.id)
    }
    byId.set(entry.id, entry)
    seenTags.add(entry.tag)
    seenOwners.add(entry.owner)
    seenRoutes.add(routeKey)
  }
  sameSet([...byId.keys()], Object.keys(actionNames), "Missing native action owner")
  return byId
}

function linkActionPolicies(sources, read, operations, messagesById, root, nativeActions = null) {
  // Confirming Rust action owners requires the compiled CV_AGENT_ACTIONS_WIRE
  // export. A checked-in JSON document alone proves only observed candidates.
  if (!sources.has(doc) && !sources.has(generatedClient)) {
    need(nativeActions === null || nativeActions === undefined, "Unexpected native action evidence without action document")
    return { observed: [], confirmed: [], mode: "absent" }
  }
  const actions = JSON.parse(read(doc)).operations, generated = read(generatedClient), ui = read(client)
  sameSet(Object.keys(actionNames), Object.keys(actions), "Action document")
  verifyActionProjection(generated, actions)
  const consumerTrace = verifyActionConsumer(ui, root)
  const ownersById = nativeActions !== null && nativeActions !== undefined
    ? verifyActionOwnerEvidence(nativeActions, actions, operations)
    : null
  const observed = [], confirmed = []
  for (const [name, symbol] of Object.entries(actionNames)) {
    const { policy, ...wire } = actions[name]
    need(isDeepStrictEqual(wire, messagesById[name]), "Message projection mismatch " + name)
    const row = need(operations.get(key(wire.method, wire.path)), "No native action " + name)
    need(row.pilot === "actions" && wire.request && wire.response && wire.action, "Incomplete action " + name)
    need(Array.isArray(policy?.errors) && policy.errors.length && policy.errors.every(e => typeof e === "string" && e), "Missing errors " + name)
    const input = policy.schemas?.request, output = policy.schemas?.response
    need(input?.type === "object" && output?.type === "object" && output.required?.includes("ok")
      && output.properties?.ok?.type === "boolean", "Missing precise schemas " + name)
    for (const side of ["request", "response"]) {
      for (const property of Object.keys(wire[side].properties)) {
        need(Object.hasOwn(policy.schemas[side].properties, property), "Missing schema member " + name + "." + property)
      }
    }
    need(Number.isSafeInteger(policy.successStatus) && policy.successStatus >= 200 && policy.successStatus < 300,
      "Missing final status " + name)
    need(policy.deadlines?.clientAttempt?.value > 0 && Object.hasOwn(policy.deadlines, "engine"), "Missing deadline " + name)
    need(read(responses).includes('"' + name + '": AgentActionResponses["' + name + '"]'), "Response not linked " + name)
    for (const group of ["limits", "values", "deadlines"]) {
      const data = policy[group]
      need(data && typeof data === "object" && !Array.isArray(data), "Missing " + name + "." + group)
      for (const field of Object.values(data)) {
        const valid = group === "values" ? Array.isArray(field) && field.length && field.every(x => typeof x === "string")
          : group === "limits" ? Number.isSafeInteger(field?.value) && field.value >= 0 && ["items", "utf16", "unicodeScalars", "bytes"].includes(field.unit)
          : field?.unit === "ms" && (field.value === null || Number.isFinite(field.value))
        need(valid, "Invalid " + name + "." + group)
      }
    }
    const generatedUse = new RegExp("\\b" + symbol + "(?:\\.(?:prepare|read))?\\s*\\(")
    need(generated.includes(name) && generated.includes(symbol) && generatedUse.test(ui), "Missing action client call " + name)
    const owner = ownersById?.get(name) ?? null
    row.actionProjection = {
      file: doc, symbol, policy: Object.keys(policy).sort(),
      calls: consumerTrace.filter(call => call.symbol.split(".")[0] === symbol),
      status: owner ? "confirmed-native-owner" : "observed-candidate",
      owner: owner ? {
        id: owner.id, tag: owner.tag, owner: owner.owner, native: owner.native,
        verifiedBy: nativeEvidenceSource,
      } : null,
    }
    observed.push(name)
    if (owner) confirmed.push(name)
  }
  return { observed: observed.sort(), confirmed: confirmed.sort(), mode: ownersById ? "native-export" : "observed-only" }
}

export function inventory(sources, root = process.cwd(), options = {}) {
  const read = file => need(sources.get(file), "Missing source " + file)
  const { entries, mechanisms } = httpRegistry(read)
  const catalogPaths = joinCatalog(read, entries)
  const contract = JSON.parse(read(messages)).operations
  joinMessages(read, entries, contract)
  joinShapes(sources, read, entries)
  const http = sorted(entries.values())
  for (const row of http) row.transport = "http"
  const tauri = sorted(tauriRegistry(read))
  for (const item of tauri) {
    need(!entries.has(item.id), "Duplicate operation " + item.id)
    entries.set(item.id, item)
  }
  const pilot = linkPilot(read, entries, sources.has(doc) || sources.has(generatedClient))
  for (const row of http) {
    if (row.message?.sse.length) need(row.stream, "Unreviewed native stream " + row.id)
    if (row.stream && row.message) need(row.message.sse.length, "Empty message stream " + row.id)
  }
  const actionLinks = linkActionPolicies(sources, read, entries, contract, root, options?.nativeActions ?? null)
  const global = [], outside = []
  for (const row of [...http, ...tauri]) {
    const included = row.catalog || row.explicitUi
    row.scope = row.private ? "test-only" : row.explicitUi ? "ui-witness-or-grant" : row.catalog ? "catalog-method-candidate" : "native-only-unresolved"
    row.coverage = row.actionProjection?.owner ? "confirmed-action-candidate"
      : row.actionProjection ? "observed-action-candidate"
      : row.message || row.screen || row.signature ? "partial" : "unproven"
    ;(included ? global : outside).push(row)
  }
  const fixtures = http.filter(row => row.fixtures)
  const commands = tauri.filter(row => row.transport === "tauri" && !row.private)
  const summary = {
    catalogPaths, httpWithinCatalog: http.filter(row => row.catalog).length,
    httpBeyondCatalogWithWitness: http.filter(row => !row.catalog && row.explicitUi).map(row => row.id),
    httpCandidates: global.filter(row => row.transport === "http").length,
    unresolvedNativePairs: outside.filter(row => row.transport === "http").length,
    messagePairs: Object.keys(contract).length, agentScreenPairs: http.filter(row => row.screen).length,
    fixturePairs: fixtures.length, fixturePaths: new Set(fixtures.map(row => row.path)).size,
    studioCommands: commands.length, generatedSignatures: commands.filter(row => row.signature).length,
    unknownRequestEnvelope: commands.filter(row => row.signature?.opaqueRequestEnvelope).length,
    unknownRequest: commands.filter(row => row.signature?.request === "unknown").length,
    unknownResponse: commands.filter(row => row.signature?.response === "unknown").length,
    privateCommands: tauri.filter(row => row.private).length,
    localEnginePairs: http.filter(row => row.native.some(entry => entry.file === engine)).length,
    localEngineWithConsumer: http.filter(row => row.explicitUi && row.native.some(entry => entry.file === engine)).length,
    sharedEnginePaths: http.filter(row => row.authority === "shared-path").map(row => row.id),
    windowEvents: tauri.filter(row => row.transport === "window-event").length,
    subscriptions: tauri.filter(row => row.transport === "subscription").length,
    streamVariants: global.filter(row => row.stream).map(row => ({ id: row.id, variant: row.stream })),
    globalCandidates: global.length, pilotDistinct: Object.values(pilot).flat().length,
    pilotGroups: Object.fromEntries(Object.entries(pilot).map(([group, ids]) => [group, ids.length])),
    observedActions: actionLinks.observed,
    confirmedActions: actionLinks.confirmed,
    actionEvidence: actionLinks.mode,
    linkedActions: actionLinks.confirmed,
    completeProvenByInventory: 0,
  }
  need(summary.globalCandidates === summary.httpCandidates + summary.studioCommands + summary.subscriptions + summary.windowEvents, "Channel counted twice")
  return { summary, pilot, operations: global, outside, explicitProtocolMethods: mechanisms }
}

export function main(args, options = {}) {
  const params = new Map()
  for (const arg of args) {
    const match = /^(--commit|--root)=(.+)$/.exec(arg)
    const name = match?.[1] ?? arg
    need((match || name === "--require-actions" || name === "--native-actions-stdin") && !params.has(name),
      "Unexpected or repeated option " + arg)
    params.set(name, match?.[2] ?? true)
  }
  const commit = params.get("--commit") ?? null
  const root = params.get("--root") ?? process.cwd()
  need(!(commit && params.has("--native-actions-stdin")), "Cannot pair --commit with --native-actions-stdin")
  let nativeActions = options?.nativeActions ?? null
  if (params.has("--native-actions-stdin")) {
    const raw = options?.stdin !== undefined ? options.stdin : readFileSync(0, "utf8")
    need(typeof raw === "string" && raw.trim().length > 0, "Missing native action evidence on stdin")
    nativeActions = JSON.parse(raw)
  }
  const report = inventory(snapshot(root, commit), root, { nativeActions })
  const ok = !params.has("--require-actions") || (
    report.summary.actionEvidence === "native-export" &&
    report.summary.confirmedActions.length === Object.keys(actionNames).length &&
    report.summary.linkedActions.length === Object.keys(actionNames).length
  )
  return { ok, check: "operation-inventory", commit, ...report }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = main(process.argv.slice(2))
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    if (!result.ok) process.exitCode = 1
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, check: "operation-inventory", error: error.message }) + "\n")
    process.exitCode = 1
  }
}
