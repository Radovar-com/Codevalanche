// The contract of the routes the screens ask the engine for (Ș3, 28 Nov 2026).
//
// Until now `message_contract.json` covered 28 agent-message operations, while
// the screens named the other engine routes as strings written by hand: a
// route renamed or removed in Rust broke a screen with no error anywhere. This
// generator reads every route a screen names that Rust also names, writes it
// to `contracts/workspace_routes.json`, and generates the typed paths the
// screens can build their addresses from:
// `lib/generated/contracts/workspace-routes/index.ts`.
//
//   node scripts/contracts/workspace-routes-gen.mjs          write both files
//   node scripts/contracts/workspace-routes-gen.mjs --check  fail when either is stale
//
// The contract is the address and the Rust file that declares it. Bodies stay
// with each route's own types until the engine describes them.
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..")
export const API_PREFIX = "/api/"
export const DESKTOP_PREFIX = API_PREFIX + "codevalanche-desktop/"
export const AGENT_PREFIX = DESKTOP_PREFIX + "agent/"
export const CONTRACT_FILE = "contracts/workspace_routes.json"
export const TYPES_FILE = "lib/generated/contracts/workspace-routes/index.ts"
const CONVERSATION_ROUTE_SOURCE = "desktop/native/rust/codevalanche-conversations/src/routes.rs"
const AGENT_ROUTE_SOURCE = "desktop/native/rust/codevalanche-agent-runtime/src/http/bindings.rs"
const PREVIEW_ROUTE_SOURCE = "desktop/native/rust/codevalanche-workspace-preview/src/lib.rs"
const PROJECTS_ROUTE_SOURCE = "desktop/native/rust/codevalanche-projects/src/http.rs"
const AI_CONNECTIONS_ROUTE_SOURCE = "desktop/native/rust/codevalanche-ai-connections/src/routes.rs"
const INGRESS_ROUTE_SOURCE = "desktop/src-tauri/src/proxy/http_ingress/routes.rs"
const DESKTOP_DOMAIN_ROUTE_SOURCE = "desktop/domains/api/src/routes.rs"
const STORAGE_ROUTE_SOURCE = "desktop/src-tauri/src/native_route_storage.rs"
const ARTIFACTS_ROUTE_SOURCE = "desktop/src-tauri/src/native_route_extensions/artifacts.rs"
const TEMPLATE_SLOT = /\$\{(?:[^{}]|\{[^{}]*\})*\}/gu
// A Rust test module may also live in a `<module>_tests/` folder next to its module.
const NOT_PRODUCT = /\.(?:test|spec)\.|(?:^|\/)(?:tests?|__tests__|examples|fixtures)\/|_tests?\.rs$|_tests?\/|(?:^|\/)tests?\.rs$|\.generated\./u
const WORKSPACE_CALL = /requestCodevalancheWorkspace\(\s*[^,()]+(?:\([^()]*\))?[^,()]*,\s*([`'"])(\/[^`'"]*)\1/gu
const GLUED_QUERY = /`(\/api\/[\w/${}.-]*?[\w-])\$\{\w+\}`/gu
// A screen that builds its address from this catalog names the route in catalog form.
const CATALOG_CALL = /codevalancheRoutePath\(\s*(["'`])(\/api\/[^"'`]+)\1/gu

function workspaceConversationRoute(source, routeId) {
  const table = (source ?? "").match(/pub\s+const\s+DEFINITIONS:\s*&\[Definition\]\s*=\s*&\[([\s\S]*?)\];/u)?.[1] ?? ""
  const definitions = [...table.matchAll(/^\s*Definition\s*\{\s*id:\s*RouteId::(\w+),\s*path:\s*"([^"]+)",\s*methods:\s*&\[([^\]]*)\]\s*,?\s*\}/gmu)]
    .filter(([, id]) => id === routeId)
  if (definitions.length !== 1) throw new Error(`Expected one ${routeId} route in ${CONVERSATION_ROUTE_SOURCE}`)
  const [, , path, methodList] = definitions[0]
  const methods = [...methodList.matchAll(/"([A-Z]+)"/gu)].map(([, method]) => method)
  if (!methods.length || new Set(methods).size !== methods.length) {
    throw new Error(`Route ${path} must declare distinct HTTP methods in ${CONVERSATION_ROUTE_SOURCE}`)
  }
  return { ...workspacePath(path), methods }
}

function workspaceConversationOperation(source, routeId, requiredMethod) {
  const { methods, ...route } = workspaceConversationRoute(source, routeId)
  const method = requiredMethod ?? (methods.length === 1 ? methods[0] : undefined)
  if (!method || !methods.includes(method)) {
    throw new Error(`Workspace conversation route ${routeId} must declare ${requiredMethod ?? "one HTTP method"} in ${CONVERSATION_ROUTE_SOURCE}`)
  }
  return { ...route, method }
}

function workspaceRegisteredRoute(source, sourceFile, tail) {
  const table = (source ?? "").match(/pub\s+const\s+ROUTES:\s*&\[RouteDefinition\]\s*=\s*&\[([\s\S]*?)\];/u)?.[1] ?? ""
  const definitions = [...table.matchAll(/RouteDefinition\s*\{\s*path:\s*"([^"]+)",\s*methods:\s*(?:&\[([^\]]*)\]|([A-Z][A-Z_0-9]*))\s*,?\s*\}/gu)]
    .filter(([, path]) => path.endsWith(`/${tail}`))
  if (definitions.length !== 1) throw new Error(`Expected one ${tail} route in ${sourceFile}`)
  const [, path, inlinePairs, methodConstant] = definitions[0]
  const pairs = inlinePairs ?? source.match(
    new RegExp(`^const\\s+${methodConstant}\\s*:\\s*&\\[\\(&str,\\s*&str\\)\\]\\s*=\\s*&\\[([^\\]]*)\\]\\s*;`, "mu"),
  )?.[1]
  if (pairs === undefined) throw new Error(`Route ${path} references unresolved ${methodConstant} in ${sourceFile}`)
  const methods = [...pairs.matchAll(/\(\s*"([A-Z]+)"\s*,\s*"[^"]+"\s*\)/gu)].map(([, method]) => method)
  if (!methods.length || new Set(methods).size !== methods.length) {
    throw new Error(`Route ${path} must declare distinct HTTP methods in ${sourceFile}`)
  }
  return { ...workspacePath(path), methods }
}

function workspacePath(path) {
  const params = [...path.matchAll(/\[(\w+)\]/gu)].map(([, name]) => name)
  return { path: path.replace(/\[\w+\]/gu, ":param"), params }
}

function desktopAiConnectionsRoute(source, tail) {
  const prefix = source?.match(/\bpath:\s*concat!\(\s*"([^"]+)"\s*,\s*\$path\s*\)/u)?.[1]
  const table = source?.match(/pub\s+const\s+ROUTES:\s*&\[Route\]\s*=\s*&\[([\s\S]*?)\];/u)?.[1] ?? ""
  const definitions = [...table.matchAll(/\broute!\(\s*"([^"]+)"\s*,\s*"[^"]+"\s*,\s*([^)]*)\)/gu)]
    .filter(([, path]) => path === tail)
  if (!prefix || definitions.length !== 1) throw new Error(`Expected one ${tail} route and its prefix in ${AI_CONNECTIONS_ROUTE_SOURCE}`)
  const [, , methodList] = definitions[0]
  const methods = [...methodList.matchAll(/"([A-Z]+)"/gu)].map(([, method]) => method)
  if (!methods.length || new Set(methods).size !== methods.length) {
    throw new Error(`Route ${tail} must declare distinct HTTP methods in ${AI_CONNECTIONS_ROUTE_SOURCE}`)
  }
  return { ...workspacePath(prefix + tail), methods }
}

// The Studio discovery URL is a native GET alias, separate from the desktop model service.
function studioModelsRoute(source) {
  const paths = [...(source ?? "").matchAll(/^\s*Self::Models\s*=>\s*"(\/api\/[^"]+)"/gmu)]
  const admission = source?.match(/pub fn match_route\b[^{]*\{\s*(?:\/\/[^\n]*\n\s*)*if method != Method::GET\s*\{\s*return None;/u)
  if (paths.length !== 1 || !admission) throw new Error("Expected one native GET model discovery route in " + INGRESS_ROUTE_SOURCE)
  return { ...workspacePath(paths[0][1]), methods: ["GET"] }
}

function desktopDomainRoute(source, domain) {
  const table = (source ?? "").match(/pub\s+const\s+ROUTES:\s*&\[Route\]\s*=\s*&\[([\s\S]*?)\];/u)?.[1] ?? ""
  const definitions = [...table.matchAll(/\bnative!\(\s*"([^"]+)",\s*"([^"]+)",\s*(\w+)\s*\)/gu)]
    .filter(([, , , owner]) => owner === domain)
  if (definitions.length !== 1) throw new Error(`Expected one ${domain} route in ${DESKTOP_DOMAIN_ROUTE_SOURCE}`)
  const [, path, methodList] = definitions[0]
  const methods = methodList.split(",").map(method => method.trim())
  if (methods.some(method => !/^[A-Z]+$/u.test(method)) || new Set(methods).size !== methods.length) {
    throw new Error(`Route ${path} must declare distinct HTTP methods in ${DESKTOP_DOMAIN_ROUTE_SOURCE}`)
  }
  return { ...workspacePath(path), methods }
}

function desktopStorageRoute(source) {
  const path = source?.match(/^pub\s+const\s+PATH:\s*&str\s*=\s*"([^"]+)"\s*;/mu)?.[1]
  const pairs = source?.match(/impl\s+ExtensionHandler\s+for\s+StorageRoute\s*\{\s*fn\s+methods\b[^{]*\{\s*&\[([^\]]*)\]\s*\}/u)?.[1]
  if (!path || pairs === undefined) throw new Error('Expected the StorageRoute path and admission methods in ' + STORAGE_ROUTE_SOURCE)
  const methods = [...pairs.matchAll(/\(\s*"([A-Z]+)"\s*,\s*"[^"]+"\s*\)/gu)].map(([, method]) => method)
  if (!methods.length || new Set(methods).size !== methods.length) {
    throw new Error('StorageRoute must declare distinct HTTP methods in ' + STORAGE_ROUTE_SOURCE)
  }
  return { ...workspacePath(path), methods }
}

function workspaceArtifactsReadRoute(source) {
  const prefix = source?.match(/^const\s+PREFIX:\s*&str\s*=\s*"([^"]+)"\s*;/mu)?.[1]
  const suffix = source?.match(/^const\s+SUFFIX:\s*&str\s*=\s*"([^"]+)"\s*;/mu)?.[1]
  const pairs = source?.match(/impl\s+ExtensionHandler\s+for\s+Artifacts\s*\{\s*fn\s+methods\b[^{]*\{\s*&\[([^\]]*)\]\s*\}/u)?.[1]
  const methods = [...(pairs ?? "").matchAll(/\(\s*"([A-Z]+)"\s*,\s*"workspace\.read"\s*\)/gu)].map(([, method]) => method)
  if (!prefix || !suffix || methods.length !== 1) {
    throw new Error("Expected one Artifacts read admission with its path in " + ARTIFACTS_ROUTE_SOURCE)
  }
  return { ...workspacePath(prefix + "[workspaceId]" + suffix), methods }
}

function readWorkspaceRouteSource(root, path) {
  // Screens and settings anchors that moved are the coverage map's to fix;
  // a missing file reads as absent so the route inventory still comes out.
  try { return readFileSync(join(root, path), "utf8") } catch (error) { if (error.code === "ENOENT") return null; throw error }
}

export async function buildWorkspaceRoutes(root = ROOT, read = path => readWorkspaceRouteSource(root, path)) {
  const { readInventory, findRoutes } = await import(pathToFileURL(join(root, "teste/genereaza-acoperire.mjs")).href)
  // Exclude the catalog itself: it would make every route look live.
  // Its siblings contain the actual requests imported by Studio (for example,
  // desktop-information-routes and owner-approvals). Keep them in the scan.
  const files = execFileSync("git", ["ls-files", "-z", "-co", "--exclude-standard", "--", "app", "components", "hooks", "lib", "desktop"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 })
    .split("\u0000").filter(Boolean).filter(path => path !== TYPES_FILE)
  // A screen that builds an address from the catalog still names that route for the coverage map.
  const readNamingCatalogCalls = path => {
    const code = read(path)
    if (!code?.includes("codevalancheRoutePath(") || path.startsWith("desktop/")) return code
    return code + "\n" + [...code.matchAll(CATALOG_CALL)].map(match => JSON.stringify(match[2])).join("\n")
  }
  const mapped = readInventory(root, readNamingCatalogCalls, { allowIncomplete: true, files }).find(group => group.key === "routes")?.rows ?? []
  if (mapped.length === 0) throw new Error("No routes in the inventory")
  // The coverage map reads 22 Rust route tables and only full "/api/..."
  // strings on the screen side. Three kinds of real routes fall outside it:
  // routes Rust declares elsewhere (the browser, GitHub, automations...),
  // addresses a screen builds through `requestCodevalancheWorkspace`, whose
  // "/api/codevalanche/workspaces/<id>" prefix is written once in the helper,
  // and an address with its query glued on (`/folders${query}`).
  const product = files.filter(path => !NOT_PRODUCT.test(path))
  const rust = product.filter(path => path.startsWith("desktop/") && path.endsWith(".rs"))
    .map(path => [path, read(path)]).filter(([, code]) => code?.includes(API_PREFIX))
  const ui = product.filter(path => !path.startsWith("desktop/") && /\.(?:tsx?|jsx?|mjs)$/u.test(path)).flatMap(path => {
    const code = read(path) ?? ""
    const built = [
      ...[...code.matchAll(WORKSPACE_CALL)].map(match => "/api/codevalanche/workspaces/:param" + match[2].replace(TEMPLATE_SLOT, ":param")),
      ...[...code.matchAll(GLUED_QUERY)].map(match => match[1].replace(TEMPLATE_SLOT, ":param")),
      ...[...code.matchAll(CATALOG_CALL)].map(match => match[2]),
    ].map(address => JSON.stringify(address))
    return built.length ? [[path, code], [path, built.join("\n")]] : [[path, code]]
  })
  const byPath = new Map(mapped.map(row => [row.id, row.sources[1].path]))
  for (const row of findRoutes(ui, rust)) if (!byPath.has(row.id)) byPath.set(row.id, row.sources[1].path)
  // Studio calls these operations by name. Their Rust definitions keep them
  // in the catalog after the screens stop spelling out their addresses.
  const conversationRoutes = read(CONVERSATION_ROUTE_SOURCE)
  const conversationOperations = {
    read: workspaceConversationOperation(conversationRoutes, "Conversation", "GET"),
    create: workspaceConversationOperation(conversationRoutes, "Conversations", "POST"),
    fork: workspaceConversationOperation(conversationRoutes, "Fork", "POST"),
  }
  const conversationTransferOperations = {
    codevalancheExportWorkspaceConversationRequest: workspaceConversationOperation(conversationRoutes, "ConversationExport"),
    codevalanchePreviewWorkspaceConversationImportRequest: workspaceConversationOperation(conversationRoutes, "ConversationImportPreview"),
    codevalancheImportWorkspaceConversationRequest: workspaceConversationOperation(conversationRoutes, "ConversationImport"),
  }
  const conversationActivityRequests = {
    codevalancheWorkspaceConversationMessagesRequests: workspaceConversationRoute(conversationRoutes, "Messages"),
    codevalancheWorkspaceConversationActivityContextRequests: workspaceConversationRoute(conversationRoutes, "ActivityContext"),
    codevalancheWorkspaceConversationReactionsRequests: workspaceConversationRoute(conversationRoutes, "Reactions"),
    codevalancheDesktopVoiceTranscribeRequests: workspaceConversationRoute(conversationRoutes, "VoiceTranscribe"),
  }
  for (const { path } of [
    ...Object.values(conversationOperations),
    ...Object.values(conversationTransferOperations),
    ...Object.values(conversationActivityRequests),
  ]) {
    byPath.set(path, CONVERSATION_ROUTE_SOURCE)
  }
  const agentRoutes = read(AGENT_ROUTE_SOURCE)
  const review = workspaceRegisteredRoute(agentRoutes, AGENT_ROUTE_SOURCE, "ai-review-decisions")
  byPath.set(review.path, AGENT_ROUTE_SOURCE)
  const liveRunningWork = workspaceRegisteredRoute(agentRoutes, AGENT_ROUTE_SOURCE, "agent/live/stream")
  if (liveRunningWork.methods.length !== 1 || liveRunningWork.methods[0] !== "GET") {
    throw new Error("The live running-work stream must be read-only in " + AGENT_ROUTE_SOURCE)
  }
  byPath.set(liveRunningWork.path, AGENT_ROUTE_SOURCE)
  const subagentCommand = workspaceRegisteredRoute(agentRoutes, AGENT_ROUTE_SOURCE, "subagents")
  byPath.set(subagentCommand.path, AGENT_ROUTE_SOURCE)
  const previewRoutes = read(PREVIEW_ROUTE_SOURCE)
  const previewRequests = {
    codevalancheWorkspacePreviewRequests: workspaceRegisteredRoute(previewRoutes, PREVIEW_ROUTE_SOURCE, "preview"),
    codevalancheWorkspacePreviewLogsRequests: workspaceRegisteredRoute(previewRoutes, PREVIEW_ROUTE_SOURCE, "preview/logs"),
    codevalancheWorkspaceVisualProofRequests: workspaceRegisteredRoute(previewRoutes, PREVIEW_ROUTE_SOURCE, "visual-proof"),
  }
  for (const { path } of Object.values(previewRequests)) byPath.set(path, PREVIEW_ROUTE_SOURCE)
  const projectRoutes = read(PROJECTS_ROUTE_SOURCE)
  const projectRequests = {
    codevalancheWorkspaceFilesRequests: workspaceRegisteredRoute(projectRoutes, PROJECTS_ROUTE_SOURCE, "files"),
    codevalancheWorkspaceFileOperationRequests: workspaceRegisteredRoute(projectRoutes, PROJECTS_ROUTE_SOURCE, "files/operation"),
    codevalancheWorkspaceFileStatusRequests: workspaceRegisteredRoute(projectRoutes, PROJECTS_ROUTE_SOURCE, "files/status"),
    codevalancheWorkspaceSearchReplaceRequests: workspaceRegisteredRoute(projectRoutes, PROJECTS_ROUTE_SOURCE, "search-replace"),
    codevalancheWorkspaceSelectiveApplyRequests: workspaceRegisteredRoute(projectRoutes, PROJECTS_ROUTE_SOURCE, "compare/selective-apply"),
  }
  for (const { path } of Object.values(projectRequests)) byPath.set(path, PROJECTS_ROUTE_SOURCE)
  const aiConnectionsRoutes = read(AI_CONNECTIONS_ROUTE_SOURCE)
  const studioModels = studioModelsRoute(read(INGRESS_ROUTE_SOURCE))
  byPath.set(studioModels.path, INGRESS_ROUTE_SOURCE)
  const localAi = desktopAiConnectionsRoute(aiConnectionsRoutes, "local-ai")
  byPath.set(localAi.path, AI_CONNECTIONS_ROUTE_SOURCE)
  const localAiBrowse = desktopAiConnectionsRoute(aiConnectionsRoutes, "local-ai/browse")
  byPath.set(localAiBrowse.path, AI_CONNECTIONS_ROUTE_SOURCE)
  const claudeAuth = desktopAiConnectionsRoute(aiConnectionsRoutes, "claude/auth")
  byPath.set(claudeAuth.path, AI_CONNECTIONS_ROUTE_SOURCE)
  const localServers = desktopDomainRoute(read(DESKTOP_DOMAIN_ROUTE_SOURCE), "LocalServers")
  byPath.set(localServers.path, DESKTOP_DOMAIN_ROUTE_SOURCE)
  const storage = desktopStorageRoute(read(STORAGE_ROUTE_SOURCE))
  byPath.set(storage.path, STORAGE_ROUTE_SOURCE)
  const artifacts = workspaceArtifactsReadRoute(read(ARTIFACTS_ROUTE_SOURCE))
  byPath.set(artifacts.path, ARTIFACTS_ROUTE_SOURCE)
  const methodRequests = {
    codevalancheAiReviewDecisionsRequests: review,
    codevalancheAgentLiveRunningWorkRequests: liveRunningWork,
    codevalancheAgentSubagentRequests: subagentCommand,
    ...conversationActivityRequests,
    ...previewRequests,
    ...projectRequests,
    codevalancheStudioModelsRequests: studioModels,
    codevalancheDesktopLocalAiRequests: localAi,
    codevalancheDesktopLocalAiBrowseRequests: localAiBrowse,
    codevalancheDesktopClaudeAuthRequests: claudeAuth,
    codevalancheDesktopLocalServersRequests: localServers,
    codevalancheWorkspaceArtifactsRequests: artifacts,
  }
  const routes = [...byPath].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const contract = {
    revision: 1,
    source: "scripts/contracts/workspace-routes-gen.mjs: renderer routes declared in Rust, plus selected operations generated directly from Rust",
    routes: routes.map(([id, rustPath]) => ({
      path: id,
      params: (id.match(/:(?:param|rest)/gu) ?? []).length,
      // The file only: a line number would turn this red on every unrelated Rust edit.
      rust: rustPath,
    })),
  }
  return {
    contract: JSON.stringify(contract, null, 2) + "\n",
    types: renderTypes(contract.routes, conversationOperations, conversationTransferOperations, methodRequests),
  }
}

function renderRequest({ path, method, params }) {
  const signature = params.map(param => `${param}: string`).join(", ")
  const pathArguments = [JSON.stringify(path), ...params].join(", ")
  const request = `{ path: codevalancheRoutePath(${pathArguments}), method: ${JSON.stringify(method)} } as const`
  return { signature, request }
}

function renderTypes(routes, conversation, transfer, methodRequests) {
  const list = routes.map(route => `  ${JSON.stringify(route.path)},`).join("\n")
  const transferRequests = Object.entries(transfer).map(([name, operation]) => {
    const { signature, request } = renderRequest(operation)
    return `export function ${name}(${signature}) {
  return ${request}
}`
  }).join("\n\n")
  const methodRequestDescriptors = Object.entries(methodRequests).map(([name, route]) => {
    const members = route.methods.map(method => {
      const { signature, request } = renderRequest({ ...route, method })
      return `  ${JSON.stringify(method)}: (${signature}) => (${request}),`
    }).join("\n")
    return `export const ${name} = {
${members}
} as const`
  }).join("\n\n")
  return `// Generated by scripts/contracts/workspace-routes-gen.mjs from ${CONTRACT_FILE}. Do not edit.
// Engine routes declared in Rust (${routes.length} routes).

const CODEVALANCHE_ROUTES = [
${list}
] as const

type CodevalancheRoute = (typeof CODEVALANCHE_ROUTES)[number]

type RouteParams<P extends string> = P extends \`\${string}:\${"param" | "rest"}\${infer Rest}\` ? [string, ...RouteParams<Rest>] : []

/**
 * The address of a contract route with its parameters filled in, in order.
 * A \`:param\` is one encoded path segment; a \`:rest\` keeps its slashes and
 * encodes each segment. A route missing from the contract does not compile.
 */
export function codevalancheRoutePath<P extends CodevalancheRoute>(route: P, ...params: RouteParams<P>): string {
  let index = 0
  return route.replace(/:(param|rest)/g, (_, kind: string) => {
    const value = (params as readonly string[])[index++]
    if (value === undefined) throw new Error(\`Missing parameter \${index} for \${route}\`)
    return kind === "rest" ? value.split("/").map(encodeURIComponent).join("/") : encodeURIComponent(value)
  })
}

export function codevalancheCreateWorkspaceConversationRequest(workspaceId: string) {
  return { path: codevalancheRoutePath(${JSON.stringify(conversation.create.path)}, workspaceId), method: ${JSON.stringify(conversation.create.method)} } as const
}

export function codevalancheForkWorkspaceConversationRequest(workspaceId: string, conversationId: string) {
  return { path: codevalancheRoutePath(${JSON.stringify(conversation.fork.path)}, workspaceId, conversationId), method: ${JSON.stringify(conversation.fork.method)} } as const
}

export function codevalancheReadWorkspaceConversationPath(workspaceId: string) {
  return codevalancheRoutePath(${JSON.stringify(conversation.read.path)}, workspaceId)
}

${transferRequests}

${methodRequestDescriptors}
`
}

async function main() {
  const { contract, types } = await buildWorkspaceRoutes()
  const outputs = [[CONTRACT_FILE, contract], [TYPES_FILE, types]]
  if (process.argv.includes("--check")) {
    const stale = outputs.filter(([file, text]) => {
      try { return readFileSync(join(ROOT, file), "utf8").replace(/\r\n/g, "\n") !== text } catch { return true }
    }).map(([file]) => file)
    if (stale.length) throw new Error(`Stale route contract: ${stale.join(", ")}. Run node scripts/contracts/workspace-routes-gen.mjs`)
    return
  }
  for (const [file, text] of outputs) {
    mkdirSync(dirname(join(ROOT, file)), { recursive: true })
    writeFileSync(join(ROOT, file), text, "utf8")
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
