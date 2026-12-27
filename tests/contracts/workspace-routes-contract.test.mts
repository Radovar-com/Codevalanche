import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"
import { buildWorkspaceRoutes, CONTRACT_FILE, TYPES_FILE } from "../../scripts/contracts/workspace-routes-gen.mjs"
import {
  codevalancheAiReviewDecisionsRequests,
  codevalancheExportWorkspaceConversationRequest,
  codevalanchePreviewWorkspaceConversationImportRequest,
  codevalancheRoutePath,
  codevalancheWorkspaceConversationMessagesRequests,
} from "../../lib/generated/contracts/workspace-routes/index.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

// Ș3 (28 Nov 2026): every engine route a screen names is in one generated
// contract, so a route Rust renames or drops turns this test red instead of
// breaking a screen in silence.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const committed = (file: string) => readFileSync(path.join(root, file), "utf8").replace(/\r\n/gu, "\n")
const ROUTES = new Set((JSON.parse(committed(CONTRACT_FILE)) as { routes: Array<{ path: string }> }).routes.map(route => route.path))
const isCodevalancheRoute = (route: string) => ROUTES.has(route)

test("the committed contract and its types are what the generator makes from today's screens and Rust", async () => {
  const { contract, types } = await buildWorkspaceRoutes(root)
  assert.equal(committed(CONTRACT_FILE), contract, "run node scripts/contracts/workspace-routes-gen.mjs")
  assert.equal(committed(TYPES_FILE), types, "run node scripts/contracts/workspace-routes-gen.mjs")
})

test("a route named only by a Rust test module folder is not a product route", () => {
  const json = JSON.parse(committed(CONTRACT_FILE)) as { routes: Array<{ path: string; rust: string }> }
  assert.deepEqual(json.routes.filter(route => /_tests?\//u.test(route.rust)).map(route => route.path), [])
  assert.equal(ROUTES.has("/api/codevalanche-desktop/terminal/open"), false, "declared only in native_route_fn7_ingress_tests/")
})

test("the contract covers every route of the coverage inventory, each with where Rust declares it", () => {
  const json = JSON.parse(committed(CONTRACT_FILE)) as { routes: Array<{ path: string; params: number; rust: string }> }
  // 28 Nov 2026: 156 (teste/ACOPERIRE.md, last regenerated earlier, says 155).
  assert.ok(json.routes.length >= 150, String(json.routes.length))
  assert.equal(ROUTES.size, json.routes.length, "no route twice")
  for (const route of json.routes) {
    assert.match(route.path, /^\/api\//u)
    assert.match(route.rust, /\.rs$/u, route.path)
    assert.ok(isCodevalancheRoute(route.path))
  }
  assert.equal(isCodevalancheRoute("/api/codevalanche/no-such-route"), false)
})

test("a route path fills its parameters as encoded segments, in order", () => {
  assert.ok(isCodevalancheRoute("/api/codevalanche/workspaces/:param/git"), "the workspace git route is in the contract")
  assert.equal(codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", "ws one/2"), "/api/codevalanche/workspaces/ws%20one%2F2/git")
  assert.throws(() => (codevalancheRoutePath as (route: string, ...params: string[]) => string)("/api/codevalanche/workspaces/:param/git"), /Missing parameter/u)
})

test("forking a conversation from the menu follows the generated route and method", async t => {
  registerRepositoryImportResolution()
  const menuFile = pathToFileURL(path.join(root, "app/studio/_components/codevalancheConversationMenuMutations.ts"))
  menuFile.search = "fork-contract-probe"
  const generatedFile = pathToFileURL(path.join(root, TYPES_FILE)).href
  const generatedProbe = "data:text/javascript," + encodeURIComponent(`
    export function codevalancheForkWorkspaceConversationRequest(workspace, conversation) {
      return { path: "/fixture/native-fork/" + encodeURIComponent(workspace) + "/" + encodeURIComponent(conversation), method: "PUT" }
    }
  `)
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolution = nextResolve(specifier, context)
      if (context.parentURL === menuFile.href && resolution.url === generatedFile) {
        return { url: generatedProbe, shortCircuit: true }
      }
      return resolution
    },
  })
  t.after(() => hook.deregister())
  const { forkConversationWithFeedback } = await import(menuFile.href) as typeof import("../../app/studio/_components/codevalancheConversationMenuMutations.ts")
  const workspaceId = "workspace one/2"
  const sourceId = "source?/task"
  const createdId = "copied-task"
  const calls: { route: string; method?: string; body: unknown }[] = []
  t.mock.method(globalThis, "fetch", async (route: string, init?: RequestInit) => {
    calls.push({ route, method: init?.method, body: JSON.parse(String(init?.body)) })
    return Response.json({ ok: true, conversation: { id: createdId } })
  })
  const navigate: string[] = []
  const mutations: unknown[] = []
  const errors: unknown[] = []
  const createdAt = "2026-11-29T12:00:00.000Z"
  await forkConversationWithFeedback({
    workspaceId,
    conversation: {
      id: sourceId, workspaceId, title: "Original task", titleSource: "user", pinned: false, archived: false,
      createdAt, updatedAt: createdAt, lastRunId: null, lastActivityId: null, lastActivityOrder: null,
      readAt: null, modelId: null, reasoningEffort: null, permissionMode: null, automationProvenance: null,
      archiveRecord: null, projectlessTaskBinding: null, deletedAt: null, forkedFromConversationId: null,
      forkedFromRunId: null, forkedFromMessageId: null, forkedAt: null,
    },
    setIsMutating: value => mutations.push(value),
    setActionError: value => errors.push(value),
    router: { push: href => navigate.push(href), replace() {}, refresh() {}, prefetch() {}, back() {}, forward() {} },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.route, "/fixture/native-fork/workspace%20one%2F2/source%3F%2Ftask")
  assert.equal(calls[0]!.method, "PUT")
  assert.match(String((calls[0]!.body as { title?: string }).title), /Original task/u)
  assert.deepEqual(navigate, ["/studio?workspaceId=workspace+one%2F2&conversationId=copied-task"])
  assert.deepEqual(mutations, [true, false])
  assert.deepEqual(errors, [null])
})

test("reading older conversation entries follows the native route and keeps its cursor", async t => {
  const resourceFile = pathToFileURL(path.join(root, "app/studio/_components/containers/studioConversationResource.ts"))
  resourceFile.search = "history-contract-probe"
  const generatedFile = pathToFileURL(path.join(root, TYPES_FILE)).href
  const generatedProbe = "data:text/javascript," + encodeURIComponent(
    "export function codevalancheReadWorkspaceConversationPath(workspace) { return '/fixture/native-history/' + encodeURIComponent(workspace) }",
  )
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolution = nextResolve(specifier, context)
      if (context.parentURL === resourceFile.href && resolution.url === generatedFile) {
        return { url: generatedProbe, shortCircuit: true }
      }
      return resolution
    },
  })
  t.after(() => hook.deregister())
  const { buildStudioConversationSliceUrl } = await import(resourceFile.href) as typeof import("../../app/studio/_components/containers/studioConversationResource.ts")
  const cursorTime = "2026-11-29T12:15:00.000Z"
  const url = new URL(buildStudioConversationSliceUrl({
    workspaceId: "workspace one/2",
    conversationId: "source?/task",
    limit: 35,
    before: 70,
    beforeEntryId: "message#7/older",
    beforeEntryCreatedAt: cursorTime,
    ifRevision: "rev?after&8",
  }), "https://history.invalid")
  assert.equal(url.pathname, "/fixture/native-history/workspace%20one%2F2")
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    slice: "1", conversationId: "source?/task", limit: "35", before: "70",
    beforeEntryId: "message#7/older", beforeCreatedAt: cursorTime, ifRevision: "rev?after&8",
  })
})

test("reading a large run event follows the native detail route and keeps its chunk scope", async t => {
  registerRepositoryImportResolution()
  const clientFile = pathToFileURL(path.join(root, "lib/agent/codevalancheAgentProtocolClient.ts"))
  clientFile.search = "event-detail-contract-probe"
  const addressFile = pathToFileURL(path.join(root, "lib/agent/codevalancheEventDetail.ts")).href
  const addressProbe = addressFile + "?event-detail-contract-probe"
  const generatedFile = pathToFileURL(path.join(root, TYPES_FILE)).href
  const generatedProbe = "data:text/javascript," + encodeURIComponent(
    "export function codevalancheRoutePath(route, runId) {"
    + "if (route !== '/api/codevalanche-desktop/agent/runs/:param/events/detail') throw Error(route);"
    + "return '/fixture/run-event-detail/' + encodeURIComponent(runId); }",
  )
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolution = nextResolve(specifier, context)
      if (context.parentURL === clientFile.href && resolution.url === addressFile) {
        return { ...resolution, url: addressProbe, shortCircuit: true }
      }
      if (context.parentURL === addressProbe && resolution.url === generatedFile) {
        return { url: generatedProbe, shortCircuit: true }
      }
      return resolution
    },
  })
  t.after(() => hook.deregister())
  const { getCodevalancheAgentRunEventDetail } = await import(clientFile.href) as typeof import("../../lib/agent/codevalancheAgentProtocolClient.ts")
  const ref = { runId: "run?/chunk", seq: 9, journalLogId: "journal&lane/2+branch" }
  const expectedPath = "/fixture/run-event-detail/run%3F%2Fchunk"
  const signal = new AbortController().signal
  const calls: Array<{ url: URL; init?: RequestInit }> = []
  const result = await getCodevalancheAgentRunEventDetail(ref, 17, async (raw, init) => {
    const url = new URL(raw, "https://run-detail.invalid")
    calls.push({ url, init })
    if (url.pathname !== expectedPath) return Response.json({ ok: false, error: "route_not_found" }, { status: 404 })
    return Response.json({ ok: true, runId: ref.runId, detail: { v: 1, ref, offset: 17, nextOffset: 20,
      totalBytes: 20, complete: true, sha256: "a".repeat(64), encoding: "base64", chunk: "YWJj" } })
  }, { signal })
  assert.equal(result.ok, true, "the request must reach the generated route")
  assert.equal(calls.length, 1)
  const { url, init } = calls[0]!
  assert.ok(init)
  assert.equal(url.pathname, expectedPath)
  assert.deepEqual(Object.fromEntries(url.searchParams), { pageVersion: "1", seq: "9", offset: "17", journalLogId: ref.journalLogId })
  assert.equal(init.method ?? "GET", "GET")
  assert.equal(init.cache, "no-store")
  assert.equal(init.signal, signal)
  assert.deepEqual(result.detail?.ref, ref)
  assert.equal(result.detail?.chunk, "YWJj")
})

// Every address a screen sends through the shared door names a route Rust has.
// A query glued on (`/folders${query}`) is not part of the route.
test("every address a screen asks through the request door is a contract route", () => {
  const files = execFileSync("git", ["ls-files", "--", "app", "components", "hooks", "lib"], { cwd: root, encoding: "utf8" })
    .split("\n").filter(file => /\.(?:tsx?|jsx?)$/u.test(file) && !/\.(?:test|spec)\./u.test(file))
  const canonical = (value: string) => value.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/gu, ":param").split("?")[0]!.replace(/([^/]):param$/u, "$1").replace(/\/+$/u, "")
  const named: string[] = []
  const missing: string[] = []
  let generated = 0 // `composerRoute.path`: tsc holds the name, the generator holds the address.
  for (const file of files) {
    const source = readFileSync(path.join(root, file), "utf8")
    generated += [...source.matchAll(/requestCodevalancheRoute\(\s*\w+(?:\.\w+)*\.path\b/gu)].length
    const direct = [...source.matchAll(/requestCodevalancheRoute\(\s*([`'"])(\/api\/[^`'"]*)\1/gu)].map(match => canonical(match[2]!))
    const workspace = [...source.matchAll(/requestCodevalancheWorkspace\(\s*[^,()]+(?:\([^()]*\))?[^,()]*,\s*([`'"])(\/[^`'"]*)\1/gu)]
      .map(match => canonical("/api/codevalanche/workspaces/:param" + match[2]!))
    // P07: screens name the route in catalog form; the address is built from the catalog.
    const catalog = [...source.matchAll(/requestCodevalancheRoute\(\s*(?:`\$\{)?codevalancheRoutePath\(\s*(["'`])(\/api\/[^"'`]*)\1/gu)].map(match => match[2]!)
    for (const route of [...direct, ...workspace, ...catalog]) (isCodevalancheRoute(route) ? named : missing).push(`${file} ${route}`)
  }
  assert.deepEqual(missing, [])
  assert.ok(named.length + generated >= 70, `${named.length} written, ${generated} generated`)
  assert.ok(named.length >= 1 && generated >= 1, "both forms must still be recognised")
})

const reviewConsumer = "app/studio/_components/containers/agentChatAiReviewDecisions.ts"
const messagesConsumer = "app/studio/_components/containers/studioChatLocalEntriesStorage.ts"
const transferConsumer = "lib/desktop/conversation-transfer/conversationTransferClient.ts"
const transferPreviewPath = codevalanchePreviewWorkspaceConversationImportRequest("workspace").path
const literalAnchors = new Map([
  [reviewConsumer, [codevalancheAiReviewDecisionsRequests.GET("workspace").path.split("/").at(-1)!]],
  [messagesConsumer, [codevalancheWorkspaceConversationMessagesRequests.POST("workspace", "conversation").path.split("/").at(-1)!]],
  [transferConsumer, [
    codevalancheExportWorkspaceConversationRequest("workspace", "conversation").path.split("/").at(-1)!,
    transferPreviewPath.split("/").at(-2)!, // Import and preview share this prefix.
  ]],
])
const hole = "\u0001"
const workspaceAddress = /^(?:https?:\/\/[^/]+)?\/api\/(?:codevalanche|creator)\/workspaces\//u

function sourceTextOfAddress(node: ts.Node): string | null {
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map(span => span.literal.text)].join(hole)
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = sourceTextOfAddress(node.left)
    const right = sourceTextOfAddress(node.right)
    if (left !== null || right !== null) return (left ?? hole) + (right ?? hole)
  }
  return null
}

function writtenWorkspaceAddresses(file: string, source: string): string[] {
  const anchors = literalAnchors.get(file)
  if (!anchors) return []
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const findings: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isLiteralTypeNode(node)) return
    const address = sourceTextOfAddress(node)?.split(/[?#]/u, 1)[0]
    if (address) {
      const workspacePath = workspaceAddress.test(address) || address.startsWith(hole) || address.startsWith("/conversations/")
      const segments = address.split("/").map(segment => segment.split(hole, 1)[0])
      const candidates = workspacePath ? segments : address.startsWith("/") ? segments.slice(1, 2) : []
      const anchor = candidates.find(segment => anchors.includes(segment ?? ""))
      if (anchor) {
        const { line } = ast.getLineAndCharacterOfPosition(node.getStart(ast))
        findings.push(`${file}:${line + 1} writes /${anchor}; use the generated request descriptor`)
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return findings
}

test("migrated workspace consumers only use generated route addresses", () => {
  const findings = [...literalAnchors.keys()].flatMap(file => writtenWorkspaceAddresses(file, committed(file)))
  assert.deepEqual(findings, [])
})

test("the address guard catches restored Review, History and split Transfer paths", () => {
  const samples = [
    [reviewConsumer, 'const path = `/api/codevalanche/workspaces/${id}/ai-review-decisions?${query}`'],
    [messagesConsumer, 'const path = "/api/codevalanche/workspaces/:param/conversations/:param/messages"'],
    [transferConsumer, 'const branch = `${base}/transfer`; const path = `${branch}/preview`'],
  ] as const
  for (const [file, sample] of samples) {
    assert.equal(writtenWorkspaceAddresses(file, sample).length, 1, file)
    assert.deepEqual(writtenWorkspaceAddresses(file, `// ${sample}`), [], file)
  }
  assert.equal(writtenWorkspaceAddresses(messagesConsumer, 'const path = base + "/mes" + "sages"').length, 1)
  assert.deepEqual(writtenWorkspaceAddresses(messagesConsumer, 'const other = "/unrelated/files/messages"'), [])
  assert.deepEqual(writtenWorkspaceAddresses(messagesConsumer, 'type HistoricalFixture = "/messages"'), [])
  assert.deepEqual(writtenWorkspaceAddresses("tests/fixtures/workspace-route.ts", samples[1][1]), [])
  assert.deepEqual(writtenWorkspaceAddresses(TYPES_FILE, samples[1][1]), [])
  assert.deepEqual(writtenWorkspaceAddresses("desktop/native/rust/codevalanche-conversations/src/routes.rs", samples[1][1]), [])
})
