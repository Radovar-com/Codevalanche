import { readFileSync } from "node:fs"
import path from "node:path"

const withoutComments = source => source.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/(^|[^:])\/\/[^\n]*/gu, "$1 ")

function conversationTransferRoutePaths(input) {
  const bridge = withoutComments(input.conversationBridge)
  const handler = bridge.match(/impl\s+ExtensionHandler\s+for\s+Handler\s*\{([\s\S]*?)\n\}/u)?.[1] ?? ""
  const matcher = /fn\s+matches\([^)]*\)\s*->\s*bool\s*\{\s*domain::routes::resolve\(path\)\.is_some\(\)\s*\}/u
  const dispatch = withoutComments(input.conversationDispatch)
  if (!matcher.test(handler) || !handler.includes("domain::dispatch::handle(")
    || !/_\s*=>\s*crate::conversation_http::handle\(/u.test(dispatch)) return []

  // The transfer arm selects the IDs. The native resolver supplies their
  // actual paths. A generated renderer path alone proves neither.
  const http = withoutComments(input.conversationHttp)
  const transferArm = http.match(/if\s+matches!\(\s*matched\.definition\.id,\s*([^)]*)\)\s*\{\s*return\s+crate::transfer::handle\(/u)?.[1] ?? ""
  const ids = new Set([...transferArm.matchAll(/\bRouteId::(\w+)/gu)].map(([, id]) => id))
  const routes = withoutComments(input.conversationRoutes)
  const resolver = routes.match(/pub\s+fn\s+resolve\([^)]*\)[^{]*\{([\s\S]*?)\n\}/u)?.[1] ?? ""
  if (!resolver.includes("DEFINITIONS.iter()")) return []
  const definitions = routes.match(/pub\s+const\s+DEFINITIONS\s*:\s*&\[Definition\]\s*=\s*&\[([\s\S]*?)\];/u)?.[1] ?? ""
  return [...definitions.matchAll(/Definition\s*\{\s*id:\s*RouteId::(\w+),\s*path:\s*"(\/api\/[^"\s]+)"/gu)]
    .flatMap(([, id, route]) => ids.has(id) ? [route] : [])
}

/** Routes added after the frozen Next surface, from their registered native owners. */
export function collectAdditionalNativeRoutePaths(input) {
  const registry = withoutComments(input.registry)
  const parts = registry.match(/const PARTS[^=]*=\s*&\[([^;]+)\];/u)?.[1] ?? ""
  const registered = (part, module, file) => {
    const body = registry.match(new RegExp(`const\\s+${part}:\\s*&\\[Registration\\]\\s*=\\s*&\\[([\\s\\S]*?)\\];`, "u"))?.[1] ?? ""
    return new RegExp(`\\b${part}\\b`, "u").test(parts)
      && registry.includes(`#[path = "${file}"]`)
      && new RegExp(`\\bmod\\s+${module}\\s*;`, "u").test(registry)
      && new RegExp(`build:\\s*${module}::build`, "u").test(body)
  }
  const routes = []
  for (const [part, module, file, source] of [
    ["STORAGE", "storage", "native_route_storage.rs", input.storage],
    ["ERROR_REPORTS", "error_reports", "native_route_error_reports.rs", input.errorReports],
    // Settings > Disk space (n10 H2.5) joined the STORAGE part; What's new online has a part of its own.
    ["STORAGE", "disk_space", "native_route_disk_space.rs", input.diskSpace],
    ["WHATS_NEW_ONLINE", "whats_new_online", "native_route_whats_new_online.rs", input.whatsNewOnline],
  ]) {
    if (source === undefined) continue
    const code = withoutComments(source)
    const route = code.match(/pub\s+const\s+PATH:\s*&str\s*=\s*"(\/api\/codevalanche-desktop\/[^"\s]+)"/u)?.[1]
    if (registered(part, module, file) && route && /fn matches\([^)]*\)[^{]*\{\s*path\s*==\s*PATH\s*\}/u.test(code)) routes.push(route)
  }
  const localGeneration = input.aiLocalGeneration === undefined ? null : withoutComments(input.aiLocalGeneration)
  const production = withoutComments(input.aiBridge).match(/impl\s+ExtensionHandler\s+for\s+NativeAiConnections\s*\{([\s\S]*?)\n\}/u)?.[1] ?? ""
  const matcher = production.match(/fn\s+matches\([^)]*\)\s*->\s*bool\s*\{([\s\S]*?)\n {4}\}/u)?.[1] ?? ""
  if (registered("FN2", "ai_connections", "native_ai_connections.rs") && /^\s*routes::lookup\(path\)\.is_some\(\)\s*(?:\|\||$)/u.test(matcher)) {
    const source = withoutComments(input.aiRoutes)
    const prefix = source.match(/path:\s*concat!\("([^"\s]+)",\s*\$path\)/u)?.[1]
    const table = source.match(/pub const ROUTES[^=]*=\s*&\[([\s\S]*?)\];/u)?.[1]
    if (!prefix || table === undefined) throw new Error("native AI route table could not be read")
    for (const match of table.matchAll(/route!\(\s*"([^"\s]+)"/gu)) routes.push(prefix + match[1])    // The local-generation proof route is owned by the configured module, and `owns` answers it while the connections feature is on.
    const generationPath = localGeneration?.match(/pub\(crate\)\s+const\s+PATH:\s*&str\s*=\s*"(\/api\/codevalanche-desktop\/[^"\s]+)"/u)?.[1]
    if (generationPath && /path\s*==\s*local_generation::PATH/u.test(input.aiConfiguredOwns ?? "")) routes.push(generationPath)
  }
  if (registered("FN4", "fn4", "native_fn4_routes.rs")) routes.push(...conversationTransferRoutePaths(input))
  return [...new Set(routes)]
}

export function readAdditionalNativeRoutePaths(root) {
  const read = file => readFileSync(path.join(root, file), "utf8")
  return collectAdditionalNativeRoutePaths({
    registry: read("desktop/src-tauri/src/native_route_extensions.rs"),
    storage: read("desktop/src-tauri/src/native_route_storage.rs"),
    errorReports: read("desktop/src-tauri/src/native_route_error_reports.rs"),
    aiBridge: read("desktop/src-tauri/src/native_ai_connections.rs"),
    aiRoutes: read("desktop/native/rust/codevalanche-ai-connections/src/routes.rs"),
    aiLocalGeneration: read("desktop/native/rust/codevalanche-ai-connections/src/configured/local_generation.rs"),
    aiConfiguredOwns: read("desktop/native/rust/codevalanche-ai-connections/src/configured/mod.rs"),
    diskSpace: read("desktop/src-tauri/src/native_route_disk_space.rs"),
    whatsNewOnline: read("desktop/src-tauri/src/native_route_whats_new_online.rs"),
    conversationBridge: read("desktop/src-tauri/src/native_fn4_routes.rs"),
    conversationDispatch: read("desktop/native/rust/codevalanche-conversations/src/dispatch.rs"),
    conversationHttp: read("desktop/native/rust/codevalanche-conversations/src/conversation_http.rs"),
    conversationRoutes: read("desktop/native/rust/codevalanche-conversations/src/routes.rs"),
  })
}
