// An explicit witness is a request from a screen with the native method and
// address. A route constant, label or generated declaration is not a request.
import ts from "typescript"
import { agent, at, desktop, key, native, need, runtime, workspace } from "./operation-inventory-http.mjs"
import { stripRustComments } from "./wire-constant-readers.mjs"

const src = "app/studio/_components/"
const cards = src + "codevalancheStudioWakeGaveUpCardModel.ts"
const recovery = src + "containers/useCodevalancheSessionRecovery.ts"
const screen = "web-remote/ui/WebRemoteApp.tsx"
const reader = "web-remote/textDelta.mjs"
const bridge = native + "codevalanche-phone-bridge/src/"
const routes = bridge + "policy.rs", relay = bridge + "policy/dispatch.rs", delta = bridge + "events/text_delta.rs"
const metadata = runtime + "http/metadata/dispatcher.rs"
export const composedRouteFiles = [cards, recovery, screen, reader, routes, relay, delta, metadata]

const check = (ok, where) => need(ok, "Composed HTTP witness " + where)
const single = (rows, label) => check(rows.length === 1, label) && rows[0]

function syntax(read, file) {
  const tree = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true)
  check(!tree.parseDiagnostics.length, file)
  const nodes = []
  function visit(node) { nodes.push(node); ts.forEachChild(node, visit) }
  visit(tree)
  const code = node => node.getText(tree)
  const locate = node => ({ file, line: at(tree.text, node.getStart(tree)), marker: code(node) })
  const one = (filter, label) => single(nodes.filter(filter), file + " " + label)
  function named(name, from) {
    one(node => ts.isImportDeclaration(node) && node.moduleSpecifier.text === from && !node.importClause?.isTypeOnly
      && node.importClause?.namedBindings?.elements?.some(item => !item.propertyName && !item.isTypeOnly && item.name.text === name), name)
  }
  function variable(name) {
    const decl = one(node => ts.isVariableDeclaration(node) && code(node.name) === name, name)
    check(decl.initializer && (decl.parent.flags & ts.NodeFlags.Const), file + " immutable " + name)
    return decl.initializer
  }
  function call(name, first) {
    return one(node => ts.isCallExpression(node) && code(node.expression) === name && node.arguments.length
      && code(node.arguments[0]) === first, name + " " + first)
  }
  return { code, locate, one, named, variable, call }
}

function post(view, request, first) {
  const call = view.call(request, first)
  const options = call.arguments[1]
  check(call.arguments.length === 2 && ts.isAwaitExpression(call.parent) && ts.isObjectLiteralExpression(options)
    && options.properties.every(property => ts.isPropertyAssignment(property) && ts.isIdentifier(property.name)), request + " options")
  const method = single(options.properties.filter(property => property.name.text === "method"), request + " method")
  check(ts.isStringLiteral(method.initializer) && method.initializer.text === "POST", request + " POST")
  return view.locate(call)
}

function rust(read, file, pattern) {
  const source = read(file)
  const match = single([...stripRustComments(source).matchAll(pattern)], file + " " + pattern)
  const index = source.indexOf(match[0])
  check(index >= 0, file)
  return { match, location: { file, line: at(source, index), marker: match[0] } }
}

function webCatalog(read) {
  const web = syntax(read, screen), plan = syntax(read, reader)
  web.named("createWebRemoteTextDeltaReader", "../textDelta.mjs")
  web.named("readWebRemoteCatalog", "../textDelta.mjs")
  web.named("readWebRemoteOptions", "./data")
  check(web.code(web.variable("catalogReader")) === "useRef(createWebRemoteTextDeltaReader())", "catalog reader")
  const request = web.call("readWebRemoteCatalog", "catalogReader.current")
  const assignment = request.parent.parent
  check(request.arguments.length === 2 && ts.isAwaitExpression(request.parent) && ts.isBinaryExpression(assignment)
    && assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken && web.code(assignment.left) === "response", "catalog response")
  const invoke = request.arguments[1]
  check(ts.isArrowFunction(invoke) && invoke.parameters.length === 1 && web.code(invoke.parameters[0]) === "path"
    && ts.isCallExpression(invoke.body) && web.code(invoke.body.expression) === "runtime.client.request"
    && invoke.body.arguments.length === 1 && ts.isObjectLiteralExpression(invoke.body.arguments[0]), "catalog call")
  const args = invoke.body.arguments[0].properties
  check(args.length === 3 && ts.isPropertyAssignment(args[0]) && web.code(args[0].name) === "method"
    && ts.isStringLiteral(args[0].initializer) && args[0].initializer.text === "GET"
    && ts.isShorthandPropertyAssignment(args[1]) && web.code(args[1]) === "path"
    && web.code(args[2]) === "...(signal ? { signal } : {})", "catalog GET")
  const display = web.call("setOptions", "readWebRemoteOptions(response.body)")
  check(display.getStart() > request.getStart() && ts.findAncestor(display, ts.isArrowFunction) === ts.findAncestor(assignment, ts.isArrowFunction), "catalog display")
  const readCall = plan.call("request", "reader.path()")
  const owner = ts.findAncestor(readCall, ts.isFunctionDeclaration)
  check(owner?.name?.text === "readWebRemoteCatalog" && owner.parameters.map(plan.code).join(",") === "reader,request"
    && readCall.arguments.length === 1 && ts.isAwaitExpression(readCall.parent), "catalog path consumer")
  const path = plan.one(node => ts.isMethodDeclaration(node) && plan.code(node.name) === "path", "delta path")
  const base = path.parameters[0]?.initializer
  check(ts.findAncestor(path, ts.isFunctionDeclaration)?.name?.text === "createWebRemoteTextDeltaReader"
    && path.parameters.length === 1 && plan.code(path.parameters[0].name) === "base" && base && ts.isStringLiteral(base)
    && path.body.statements.length === 2 && plan.code(path.body.statements[0]) === "if (!enabled) return base"
    && plan.code(path.body.statements[1]) === 'return `${base}?textDelta=${VERSION}${fingerprint ? `&base=${fingerprint}` : \'\'}`', "delta grammar")
  const rule = rust(read, routes, /route\("companion-options", Upstream, "GET", SIGNED, exact\(&\["(\w+)", "(\w+)"\]\), fixed\("([^"]+)"\), None, None\)/gu)
  rust(read, routes, /fn fixed\(path: &'static str\) -> Option<UpstreamBuilder> \{\s*Some\(Box::new\(move \|_\| path\.to_owned\(\)\)\)\s*\}/gu)
  rust(read, routes, /fn exact\(words: &'static \[&'static str\]\) -> Matcher \{\s*Box::new\(move \|segments\| \(segments == words\)\.then\(Params::default\)\)\s*\}/gu)
  const inbound = "/" + rule.match[1] + "/" + rule.match[2]
  const upstream = rule.match[3]
  check(base.text === inbound && upstream === agent + "companion", "companion mapping")
  const handler = rust(read, metadata, /"([^"]+\/agent\/companion)" if request\.method == "GET" => \{\s*let view = super::companion::CatalogView::of_query\(&request\.query\);\s*Some\(self\.companion\.handle_view\(ctx, lease\.as_ref\(\), view\)\)/gu)
  check(handler.match[1] === upstream, "companion dispatcher")
  const channel = rust(read, relay, /let delta = if route_id == "companion-options" \{\s*match read_phone_text_delta_query\(&query\)/gu)
  const query = rust(read, delta, /if versions != 1 \|\| query\.get\("textDelta"\) != Some\("([1-9]\d*)"\) \|\| bases > 1 \|\| query\.get\("base"\)\.is_some_and\(\|base\| !is_sha256_hex\(base\)\)/gu)
  check(plan.code(plan.variable("VERSION")) === query.match[1], "delta version")
  return { upstream, witnesses: [web.locate(request), web.locate(display), plan.locate(readCall), plan.locate(path),
    rule.location, handler.location, channel.location, query.location] }
}

export function linkComposedRoutes(read, operations) {
  function mark(method, path, witnesses) {
    const id = key(method, path)
    const row = check(operations.get(id), id)
    check(!row.explicitUi && row.method === method && row.path === path && row.native.length, id)
    row.witnesses = witnesses
    row.explicitUi = true
  }
  const { upstream, witnesses } = webCatalog(read)
  mark("GET", upstream, witnesses)

  const owner = syntax(read, cards)
  owner.named("codevalancheRoutePath", "../../../lib/generated/contracts/workspace-routes/index.ts")
  owner.named("studioRequest", "../../../lib/client-runtime/studioRequest.ts")
  const base = owner.variable("route"), ownerPath = workspace + "projects/owner-cards"
  check(owner.code(base) === '(workspaceId: string) => codevalancheRoutePath("' + ownerPath + '", workspaceId)', "owner card base")
  const retry = post(owner, "studioRequest", '`${route(workspaceId)}/${encodeURIComponent(id)}/retry`')
  mark("POST", ownerPath + "/:param/retry", [owner.locate(base), retry])

  const resume = syntax(read, recovery)
  resume.named("codevalancheRoutePath", "../../../../lib/generated/contracts/workspace-routes/index.ts")
  resume.named("codevalancheRouteFetchWithin", "../../../../lib/client-runtime/codevalancheRouteRequest.ts")
  const endpoint = resume.variable("RECOVERY_ENDPOINT")
  const choice = resume.variable("endpoint")
  const root = desktop + "session-recovery"
  check(resume.code(endpoint) === 'codevalancheRoutePath("' + root + '")'
    && resume.code(resume.variable("requestRouteWithin")) === "codevalancheRouteFetchWithin()", "recovery base")
  check(ts.isConditionalExpression(choice) && resume.code(choice.condition) === 'action === "continue_safely"', "recovery condition")
  const send = post(resume, "requestRouteWithin", "endpoint")
  for (const [part, tail] of [[choice.whenTrue, "continue"], [choice.whenFalse, "end-run"]]) {
    check(resume.code(part) === '`${RECOVERY_ENDPOINT}/' + tail + '`', "recovery branch " + tail)
    mark("POST", root + "/" + tail, [resume.locate(endpoint), resume.locate(part), send])
  }
}
