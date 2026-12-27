// Read the Rust tables before joining the renderer catalog. A URL alone
// cannot identify a request, and the extension's generic methods can be a
// superset of the verbs its dispatcher actually implements.
import { AGENT_PREFIX, API_PREFIX, DESKTOP_PREFIX } from "./workspace-routes-gen.mjs"

export const native = "desktop/native/rust/"
export const shell = "desktop/src-tauri/src/"
export const runtime = native + "codevalanche-agent-runtime/src/"
export const desktop = DESKTOP_PREFIX
export const workspace = "/api/codevalanche/workspaces/:param/"
export const agent = AGENT_PREFIX
const engineRuntime = API_PREFIX + "runtime/"
export const engineRoutes = {
  action: engineRuntime + ":param",
  status: engineRuntime + "status",
  health: API_PREFIX + "health",
  chat: API_PREFIX + "chat",
  pull: API_PREFIX + "pull",
  pullControl: API_PREFIX + "pull/control",
  tags: API_PREFIX + "tags",
  delete: API_PREFIX + "delete",
}
export const runs = agent + "runs/:param/"
const ai = native + "codevalanche-ai-connections/src/"
const panelFile = native + "codevalanche-projects/src/notifications/panel.rs"
const missions = shell + "native_route_extensions/missions.rs"
export const engine = native + "engine-host/codevalanche-engine-control/src/main.rs"
const definitions = [
  runtime + "http/bindings.rs", native + "codevalanche-projects/src/http.rs",
  native + "codevalanche-workspace-github/src/lib.rs", native + "codevalanche-workspace-preview/src/lib.rs",
  native + "codevalanche-workspace-publishing/src/lib.rs",
]
const conversations = native + "codevalanche-conversations/src/routes.rs"
const domain = "desktop/domains/api/src/routes.rs"
const browser = native + "browser-runtime/src/lib.rs"
const incoming = shell + "proxy/http_ingress/routes.rs"
const extensions = [
  ["android_device", workspace + "android-device"],
  ["archive_conversations", desktop + "archive/conversations"],
  ["disk_cleanup", desktop + "disk-cleanup"], ["disk_space", desktop + "storage/space"],
  ["error_reports", desktop + "error-reports"], ["excluded", workspace + "ios-preview"],
  ["extensions/acp_connections", desktop + "providers/acp/connections"],
  ["extensions/acp_registry", desktop + "providers/acp/registry"],
  ["extensions/artifacts", workspace + "artifacts"], ["storage", desktop + "storage"],
  ["web_remote", desktop + "web-remote"], ["whats_new_online", desktop + "whats-new-online"],
  ["diagnostic_export", desktop + "diagnostic-pack"], ["fn8", desktop + "diagnostics/boot-timeline"],
  ["rust_domains", desktop + "terminal-shells"], ["rust_domains", studioUiStateWritePath, 1],
]
const extensionFile = name => shell + "native_route_" + name + ".rs"
const configured = ["managed", "verification", "authentication", "local_generation"].map(name => ai + "configured/" + name + ".rs")
export const httpFiles = [...definitions, ...configured, conversations, domain, browser, incoming, missions, panelFile, engine,
  ai + "routes.rs", ai + "domain.rs", ai + "flows/http.rs",
  ...extensions.map(([name]) => extensionFile(name)), extensionFile("extensions/artifact_versions")]
export function need(value, message) {
  if (!value) throw new Error(message)
  return value
}
export function normalized(path) {
  const clean = path.replace(/\/\[\.\.\.\w+\]/g, "/:rest").replace(/\/(?:\[\w+\]|\{\w+\}|:\w+)(?=\/|$)/g,
    segment => segment === "/:rest" ? segment : "/:param")
  return need(/^\/(?:(?:api|v1)\/[\w.:/-]+|shutdown|generation-progress)$/.test(clean) && !clean.includes("//"), "Invalid route " + path) && clean
}
export function key(method, path) {
  need(/^(GET|POST|DELETE|PUT|PATCH|HEAD|OPTIONS)$/.test(method), "Unknown HTTP method " + method + " " + path)
  return method + " " + normalized(path)
}
export function at(source, index) {
  return source.slice(0, index).split("\n").length
}
const quoted = source => [...source.matchAll(/"([^"]*)"/g)].map(m => m[1])
function pairs(source) {
  const matches = [...source.matchAll(/\(\s*"(\w+)"\s*,\s*"[^"]*"\s*\)/g)]
  need(matches.length && matches.length === (source.match(/\(/g) || []).length, "Unparsed HTTP pair " + source)
  return matches.map(m => m[1])
}
function table(source, name) {
  return need(new RegExp("\\b" + name + "\\s*:\\s*&\\[[^\\]]+\\]\\s*=\\s*&\\[([\\s\\S]*?)\\];").exec(source), "Missing Rust table " + name)[1]
}
function studioUiStateWritePath(source, ingress, methods) {
  const handler = need(/^impl ExtensionHandler for StudioUiStateWrite \{[\s\S]*?^}/m.exec(source), "Missing Studio UI state write handler")
  need(methods.index > handler.index && methods.index < handler.index + handler[0].length
    && /fn matches\(&self, path: &str\) -> bool \{\s*path == STUDIO_UI_STATE\s*}/.test(handler[0]),
    "Studio UI state write binding changed")
  const path = need(/^pub const STUDIO_UI_STATE: &str = "([^"]+)";$/m.exec(source), "Missing Studio UI state write path")[1]
  const read = need(/^\s*Self::StudioUiState => "([^"]+)",$/m.exec(ingress), "Missing Studio UI state read path")[1]
  need(path === read, "Studio UI state read and write paths differ")
  return path
}

export function httpRegistry(read) {
  const entries = new Map(), mechanisms = new Set()
  function add(file, path, methods, position) {
    const source = read(file)
    need(position >= 0 && methods.length > 0 && new Set(methods).size === methods.length, "Incomplete or repeated methods for " + path)
    for (const method of methods) {
      const id = key(method, path)
      if (method === "HEAD" || method === "OPTIONS") {
        mechanisms.add(id)
        continue
      }
      const row = entries.get(id) ?? { id, method, path: normalized(path), native: [] }
      need(!row.native.some(item => item.file === file), "Duplicate native method " + id + " in " + file)
      row.native.push({ file, line: at(source, position) })
      entries.set(id, row)
    }
  }
  for (const file of [...definitions, conversations]) {
    const source = read(file), simple = file === conversations
    const block = table(source, simple ? "DEFINITIONS" : "ROUTES")
    const rows = [...block.matchAll(/\b(?:Route)?Definition\s*\{\s*(?:id:\s*RouteId::\w+,\s*)?path:\s*"([^"]+)",\s*methods:\s*(?:&\[([^\]]*)\]|([A-Z]\w*))\s*,?\s*\}/g)]
    need(rows.length > 0 && rows.length === (block.match(/\b(?:Route)?Definition\s*\{/g) || []).length, "Unparsed definition in " + file)
    for (const match of rows) {
      const [, path, inline, name] = match
      const methods = name ? table(source, name) : inline
      add(file, path, simple ? quoted(methods) : pairs(methods), source.indexOf(block) + match.index)
    }
  }
  const api = read(domain)
  const block = table(api, "ROUTES")
  const apiRows = [...block.matchAll(/(?:(?:auth|native)!\(\s*|Route\s*\{\s*path:\s*)"([^"]+)",\s*(?:methods:\s*)?"([^"]+)"/g)]
  need(apiRows.length === (block.match(/(?:auth|native)!\(|Route\s*\{/g) || []).length, "Unparsed domain route")
  for (const match of apiRows) add(domain, match[1], match[2].split(/,\s*/), api.indexOf(block) + match.index)
  const aiFile = ai + "routes.rs", aiTable = table(read(aiFile), "ROUTES")
  need(read(aiFile).includes('concat!("' + desktop + '"'), "Changed desktop prefix")
  for (const match of aiTable.matchAll(/route!\(([^)]+)\)/g)) {
    const [tail, , ...methods] = quoted(match[1])
    add(aiFile, desktop + tail, methods, read(aiFile).indexOf(aiTable) + match.index)
  }
  const configuredRoute = read(ai + "domain.rs")
  need(/fn configured_route\([\s\S]*?if input\.method != "POST"\s*\{\s*return match crate::next_methods::resolve\(&\["POST"\]/.test(configuredRoute), "Configured method contract changed")
  for (const file of configured) {
    const m = need(/\bconst PATH: &str = "([^"]+)"/.exec(read(file)), file)
    add(file, m[1], ["POST"], m.index)
  }
  const flows = ai + "flows/http.rs", flowSource = read(flows)
  for (const match of flowSource.matchAll(/const (?:SETUP|LOGIN)_PATH: &str = "([^"]+)"/g)) {
    add(flows, match[1], quoted(table(flowSource, "EXPORTED")), match.index)
  }
  const ingress = read(incoming)
  need(ingress.includes("method != Method::GET"), "Check ingress read methods")
  for (const match of ingress.matchAll(/Self::\w+ => "(\/api\/[^"]+)"/g)) add(incoming, match[1], ["GET"], match.index)
  const browserSource = read(browser)
  for (const match of browserSource.matchAll(/\(\s*"(GET|POST|DELETE|PUT|PATCH)"(?:\s*\|\s*"HEAD")?,\s*((?:"\/api\/[^"]+"\s*(?:\|\s*)?)+),?\s*\)/g)) {
    for (const path of quoted(match[2])) add(browser, path, [match[1]], match.index)
  }
  for (const [fileName, path, index = 0] of extensions) {
    const file = extensionFile(fileName), source = read(file)
    const methods = [...source.matchAll(/fn methods\(&self\)[^{]*\{([^}]+)\}/g)][index]
    need(methods, "Missing method handler in " + file)
    const route = typeof path === "function" ? path(source, ingress, methods) : path
    add(file, route, pairs(methods[1]), methods.index)
  }
  const versions = extensionFile("extensions/artifact_versions")
  const handler = need(/match request\.method\.as_str\(\) \{([\s\S]+?)_ => return/.exec(read(versions)), versions)
  add(versions, workspace + "artifact-versions", [...handler[1].matchAll(/"([A-Z]+)" =>/g)].map(m => m[1]), handler.index)
  const missionSource = read(missions)
  const kinds = new Map([...missionSource.matchAll(/"(projects(?:\/[\w/-]+)?)" => Kind::(\w+)/g)].map(m => [m[2], m[1]]))
  need(missionSource.includes('strip_prefix("projects/owner-cards/")?.strip_suffix("/retry")'), "Review dynamic mission paths")
  kinds.set("OwnerCardRetry", "projects/owner-cards/:param/retry")
  const dispatch = [...missionSource.matchAll(/\(Kind::(\w+)(?:\(id\))?, "(\w+)"\) =>/g)]
  for (const match of dispatch) add(missions, workspace + need(kinds.get(match[1]), match[1]), [match[2]], match.index)
  const panel = read(panelFile)
  const method = need(/const GET: &str = "([A-Z]+)"/u.exec(panel), "Missing panel method")[1]
  need(panel.includes("method: GET, action:"), "Missing panel binding")
  const guarded = new Set()
  for (const [kind, name, guard] of [
    ["Attention", "ATTENTION", "(Kind::Attention, method) if method == panel::ATTENTION.method"],
    ["Stream", "STREAM", "kind != Kind::Stream || request.method.as_str() != panel::STREAM.method"],
  ]) {
    const index = missionSource.indexOf(guard)
    const tail = need(kinds.get(kind), "No panel route " + kind)
    const row = panel.split("attention_read!(" + name + ":")[1]?.split(");")[0]
    need(index >= 0 && row?.includes(JSON.stringify(tail)), "Missing panel dispatch " + kind)
    add(missions, workspace + tail, [method], index)
    guarded.add(kind)
  }
  for (const kind of kinds.keys()) need(guarded.has(kind) || dispatch.some(m => m[1] === kind), "Unbound project handler " + kind)
  const engineSource = read(engine)
  const dispatchEngine = need(/match \(method\.as_str\(\), url\.as_str\(\)\) \{([\s\S]*?)"engine_route_not_found"/.exec(engineSource), "Missing engine dispatch")
  const hello = need(/const REACHABILITY_PROBE_ROUTE: &str = "(\/[^"]+)"/.exec(engineSource), "Missing engine probe route")[1]
  const engineRows = [...dispatchEngine[1].matchAll(/\("([A-Z]+)", ("\/[^"]+"|REACHABILITY_PROBE_ROUTE)\)/g)]
  need(engineRows.length === (dispatchEngine[1].match(/\("[A-Z]+",/g) || []).length, "Unparsed engine method")
  const lifecycle = []
  for (const match of engineRows) {
    const [, method, literal] = match
    const path = literal === "REACHABILITY_PROBE_ROUTE" ? hello : JSON.parse(literal)
    const dynamic = method === "POST" && /^\/api\/runtime\/(start|stop|recover)$/.test(path)
    if (dynamic && lifecycle.push(path) > 1) continue
    const target = dynamic ? engineRoutes.action : path
    add(engine, target, [method], engineSource.indexOf(dispatchEngine[1]) + match.index)
    if (method === "HEAD" || method === "OPTIONS") continue
    const entry = entries.get(key(method, target))
    entry.authority = entry.native.length > 1 ? "shared-path" : "local-engine"
    if (dynamic) entry.concretePaths = lifecycle
  }
  need(lifecycle.length === 3 && new Set(lifecycle).size === 3, "Local lifecycle variant lost")
  return { entries, mechanisms: [...mechanisms].sort() }
}
