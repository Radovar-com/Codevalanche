import { LANGUAGE_NAMES, localizedSource, localizedTexts } from "../helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"
import vm from "node:vm"
import ts from "typescript"
import { readCreatedConversation } from "../../lib/generated/contracts/workspace-routes/chat-replies.ts"
import { readConversationHistoryResponse } from "../../lib/generated/contracts/workspace-routes/conversation-report.ts"
import { codevalancheCreateWorkspaceConversationRequest, codevalancheRoutePath } from "../../lib/generated/contracts/workspace-routes/index.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../helpers/localizedTexts.mts"

const file = "app/studio/_components/containers/useCodevalancheStudioSideChat.ts"
const privateDiagnostic = "EACCES: /Users/private/chat.json\n at native:7:9"
function sourceTree() {
  return ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
}
function callbackSource(name: string) {
  const tree = sourceTree()
  let result = ""
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name && node.initializer && ts.isCallExpression(node.initializer)) result = node.initializer.arguments[0]!.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(result, `actual ${name} callback must exist`)
  return result
}
function presenterSource() {
  const tree = sourceTree()
  return tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "presentCodevalancheStudioSideChatError")?.getText(tree) ?? ""
}
// Bounded creation (30 Nov, 96d6b16c03): the actual response reader runs too.
function creationReaderSource() {
  const tree = sourceTree()
  return tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "readSideChatCreation")?.getText(tree) ?? ""
}
function compile(source: string) {
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
}
async function runCallback(name: string, options: { status?: number; error?: unknown } = {}) {
  const notices: string[] = []
  const renderResponse = async () => Response.json({ ok: false, error: privateDiagnostic }, { status: options.status ?? 500 })
  const context = {
    studioT: (key: string) => (CODEVALANCHE_STUDIO_MESSAGES_EN as Record<string, unknown>)[key],
    fetch: renderResponse,
    requestCodevalancheRoute: renderResponse,
    readCreatedConversation, readConversationHistoryResponse, codevalancheRoutePath, codevalancheCreateWorkspaceConversationRequest,
    setError: (text: string | null) => { if (text) notices.push(text) }, setLoaded: () => {},
    resolveGenerationRef: { current: 0 }, visibleReadRef: { current: null }, ownerRef: { current: "owner" }, projectTabsRef: { current: {} }, failedAddRef: { current: null },
    peekCodevalancheStudioSideChatSpare: () => null,
    setIsLoading: () => {}, SIDE_CHAT_CONVERSATION_TITLE: "Side chat",
    loadReport: async () => { throw options.error ?? new Error(privateDiagnostic) },
    createSideChat: async () => { throw options.error ?? new Error(privateDiagnostic) },
    Error, TypeError, exports: {} as { callback?: (...args: unknown[]) => Promise<unknown> },
  }
  vm.runInNewContext(compile(`${presenterSource()}; ${creationReaderSource()}; exports.callback = ${callbackSource(name)};`), context)
  const args = name === "createSideChat" ? ["w", 0] : ["w", "c"]
  const result = await context.exports.callback!(...args)
  for (const notice of notices) assert.doesNotMatch(notice, /EACCES|Users|private|native|TypeError|\/api\//)
  return { result, notices }
}
for (const callback of ["loadReport", "createSideChat"]) {
  for (const [status, code, advice] of [
    [401, "CV-CHAT-003", /sign in again/i],
    [403, "CV-CHAT-004", /project owner.*access/i],
    [429, "CV-CHAT-005", /wait.*too many/i],
  ] as const) {
    test(`${callback}: HTTP ${status} gives cause-specific recovery without API diagnostics`, async () => {
      const { result, notices } = await runCallback(callback, { status })
      assert.equal(result, callback === "loadReport" ? "failed" : null)
      assert.equal(notices.length, 1)
      assert.match(notices[0]!, new RegExp(code))
      assert.match(notices[0]!, advice)
    })
  }
}
for (const callback of ["addSideChat", "showSideChat"]) {
  test(`${callback}: exact fetch rejection gives connection advice`, async () => {
    for (const message of ["Failed to fetch", "NetworkError when attempting to fetch resource.", "Network request failed"]) {
      const { notices } = await runCallback(callback, { error: new TypeError(message) })
      assert.equal(notices.length, 1)
      assert.match(notices[0]!, /CV-CHAT-006/)
      assert.match(notices[0]!, /check.*connection/i)
    }
  })
  test(`${callback}: arbitrary TypeError does not claim a network cause`, async () => {
    for (const message of ["Unexpected property access: " + privateDiagnostic, "Failed to fetch /Users/private/chat.json"]) {
      const { notices } = await runCallback(callback, { error: new TypeError(message) })
      assert.equal(notices.length, 1)
      assert.match(notices[0]!, callback === "addSideChat" ? /CV-CHAT-002/ : /CV-CHAT-001/)
      assert.doesNotMatch(notices[0]!, /connection|network/i)
    }
  })
}
test("a missing report retains its existing missing outcome without an error", async () => {
  const { result, notices } = await runCallback("loadReport", { status: 404 })
  assert.equal(result, "missing")
  assert.deepEqual(notices, [])
})
test("all 18 languages directly translate each cause and preserve its stable support code", async () => {
  const translations = new Map<string, Set<unknown>>()
  for (const locale of LANGUAGE_NAMES) {
    const copy = localizedTexts(`${locale}Studio`) as unknown as Record<string, unknown>
    for (const [suffix, code] of [["sessionRequired", "003"], ["accessDenied", "004"], ["rateLimited", "005"], ["connectionLost", "006"]]) {
      const key = `studio.sideChat.${suffix}`
      assert.equal(typeof copy[key], "string", `${locale}:${key}`)
      assert.match(copy[key] as string, new RegExp(`\\[CV-CHAT-${code}\\]`))
      if (!translations.has(key)) translations.set(key, new Set())
      translations.get(key)!.add(copy[key])
    }
  }
  for (const [key, texts] of translations) assert.ok(texts.size >= 18, key)
})
