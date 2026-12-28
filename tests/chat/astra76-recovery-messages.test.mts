import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"
import { codevalancheRoutePath } from "../../lib/generated/contracts/workspace-routes/index.ts"
import { readConversationHistoryResponse } from "../../lib/generated/contracts/workspace-routes/conversation-report.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"

const expected = {
  "studio.failure.generic": "CV-ACTION-001",
  "studio.runStatus.failureUnknown": "CV-RUN-001",
  "studio.runFailure.unknownCode": "CV-RUN-002",
  "studio.recovery.global.title": "CV-UI-001",
  "studio.recovery.studio.title": "CV-UI-002",
  "studio.sideChat.loadFailed": "CV-CHAT-001",
  "studio.sideChat.startFailed": "CV-CHAT-002",
} as const
for (const [key, code] of Object.entries(expected)) {
  test(`${key}: localized recovery with stable ${code} in all 18 languages`, async () => {
    const texts = new Set<string>()
    for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
      const bundle = await loadCodevalancheLocaleBundle(locale)
      const text = bundle.messages[key]
      assert.equal(typeof text, "string", `${locale}:${key} must exist directly`)
      assert.match(text as string, new RegExp(`\\[${code}\\]`), `${locale}:${key} stable support code`)
      assert.doesNotMatch(text as string, /Something went wrong|EACCES|TypeError|\/Users\/|[A-Z]:\\/)
      texts.add(text as string)
    }
    assert.ok(texts.size >= 18, "each language must have its own translation")
  })
}
test("side chat catches never prefer raw HTTP/native/transport error text", () => {
  const text = fs.readFileSync(new URL("../../app/studio/_components/containers/useCodevalancheStudioSideChat.ts", import.meta.url), "utf8")
  assert.doesNotMatch(text, /setError\(payload\.error\s*\|\||setError\(resolveError instanceof Error \? resolveError\.message/)
})

test("actual side chat report callback hides API text, keeps its own load recovery", async (t) => {
  const ts = (await import("typescript")).default
  const file = fs.readFileSync(new URL("../../app/studio/_components/containers/useCodevalancheStudioSideChat.ts", import.meta.url), "utf8")
  const source = ts.createSourceFile("hook.ts", file, ts.ScriptTarget.Latest, true)
  let callback = ""
  const visit = (node: import("typescript").Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "loadReport" && node.initializer && ts.isCallExpression(node.initializer)) {
      callback = node.initializer.arguments[0]!.getText(source)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(callback)
  const presenter = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "presentCodevalancheStudioSideChatError")?.getText(source) ?? ""
  const js = ts.transpileModule(`${presenter}; const callback = ${callback};`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  const bundle = await loadCodevalancheLocaleBundle("en")
  const notices: string[] = []
  const requests: { path: string; method: string }[] = []
  t.mock.method(globalThis, "fetch", () => assert.fail("Side Chat must use the injected request port"))
  t.mock.method(console, "warn", () => {})
  const fn = new Function("codevalancheRoutePath", "requestCodevalancheRoute", "setError", "studioT", "readConversationHistoryResponse", "resolveGenerationRef", `${js}; return callback`)(
    codevalancheRoutePath,
    async (path: string, init?: RequestInit) => {
      requests.push({ path, method: init?.method ?? "GET" })
      return Response.json({ ok: false, error: "EACCES: read /Users/private/chat.json\n at native:7:9" }, { status: 500 })
    },
    (value: string) => notices.push(value),
    (key: string) => bundle.messages[key],
    readConversationHistoryResponse,
    { current: 0 },
  )
  assert.equal(await fn("w/a", "c#b"), "failed")
  assert.deepEqual(requests, [{ path: "/api/codevalanche/workspaces/w%2Fa/conversations/c%23b/report", method: "GET" }])
  assert.match(notices[0]!, /\[CV-CHAT-001\]/)
  assert.doesNotMatch(notices[0]!, /EACCES|Users|native/)
})

test("global recovery quotes only a bounded diagnostic id, never an error name or path", async () => {
  const ts = (await import("typescript")).default
  const file = fs.readFileSync(new URL("../../app/global-error.tsx", import.meta.url), "utf8")
  const source = ts.createSourceFile("global.tsx", file, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let expression = ""
  const visit = (node: import("typescript").Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "marker") expression = node.initializer!.getText(source)
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(expression)
  const read = new Function("error", `return (${expression});`)
  for (const digest of ["Error: /Users/private/file.ts", "x".repeat(81), "<script>private</script>", undefined]) {
    assert.equal(read({ digest, name: "Error at /private/work" }), "render_failed")
  }
  assert.equal(read({ digest: "12345678", name: "Error" }), "12345678")
})

// New-user audit #4 (Maintainer, 8 Nov 2026): the harness's own code is not printed
// in the sentence any more ("Support: unexpected_failure"); the CV- code stays
// in the catalog for diagnostics and the visible text drops it.
test("unknown run failure shows no technical code and never a technical suffix", async () => {
  const ts = (await import("typescript")).default
  const file = fs.readFileSync(new URL("../../app/studio/_components/containers/agentChatDesktopProtocolLifecycle.ts", import.meta.url), "utf8")
  const source = ts.createSourceFile("lifecycle.ts", file, ts.ScriptTarget.Latest, true)
  const names = new Set(["formatAgentChatDesktopProtocolFailure", "isHarnessFailureCode", "humanizeHarnessFailure"])
  const functions = source.statements.filter(node => ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text))
    .map(node => node.getText(source).replace(/^export /, "")).join("\n")
  const js = ts.transpileModule(functions, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  const en = await loadCodevalancheLocaleBundle("en")
  // n10 U1a 0020: a failure that names what to fix (none of these) has its own sentence first.
  const { CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES } = await import("../../lib/agent/codevalancheAgentErrorPresentation.ts")
  const format = new Function("studioT", "CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES", "readCodevalancheAgentFailureClassKey", "readAlternateModelFailureCopy", "describeCodevalancheStudioRunFailureDetail", `${js}; return formatAgentChatDesktopProtocolFailure`)(
    (key: string, values: Record<string, string> = {}) => String(en.messages[key]).replace(/\{(\w+)\}/g, (_, name) => values[name] ?? ""),
    CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES,
    () => null,
    () => null,
    () => null,
  )
  for (const raw of ["unexpected_failure:/Users/private/token=sk-fixture-secret", "unexpected_failure:stack at method:5:9", "unexpected_failure:/private/login/api_key-file"]) {
    const shown = format(raw)
    assert.match(shown, /CV-RUN-002/)
    assert.doesNotMatch(shown, /unexpected_failure|Support:/)
    assert.doesNotMatch(shown, /Users|private|sk-fixture|stack|api_key/)
  }
})

// The engine sends the refusal's code as the whole message, so the sentence
// is the reader's own and an edit of the English in the engine changes nothing here.
test("a start refused because no model was chosen reads as its own sentence, from the code alone", async () => {
  const { formatAgentChatDesktopProtocolFailure } = await import("../../app/studio/_components/containers/agentChatDesktopProtocolLifecycle.ts")
  const en = await loadCodevalancheLocaleBundle("en")
  const sentence = en.messages["studio.runStatus.failureModelBinding"]
  assert.equal(formatAgentChatDesktopProtocolFailure("ambiguous_model"), sentence)
  // A run saved before keeps its code beside the old English text.
  assert.equal(formatAgentChatDesktopProtocolFailure("Execution requires an exact model selection; Auto must be resolved before provider dispatch.", "ambiguous_model"), sentence)
})

test("persisted unknown-failure English keeps translating after the copy update", async () => {
  const { localizeCodevalancheRunStatusBody } = await import("../../lib/localization/codevalancheRunStatusCopy.ts")
  const { createCodevalancheTranslator } = await import("../../lib/localization/codevalancheLocaleMessages.ts")
  const body = "The run failed: Something went wrong (the run stopped).\n\nError code: detail_required"
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    await loadCodevalancheLocaleBundle(locale)
    const translator = createCodevalancheTranslator(locale)
    const localized = localizeCodevalancheRunStatusBody(body, translator)
    assert.ok(localized.includes(translator.t("studio.runStatus.failureUnknown")), locale)
    assert.doesNotMatch(localized, /Something went wrong/)
    // 1.1.19 (LOT2 0022, owner-approved): raw error codes are folded away on screen.
    assert.doesNotMatch(localized, /detail_required/)
  }
})

test("known side chat causes lead with the recovery step", async () => {
  const bundle = await loadCodevalancheLocaleBundle("en")
  assert.match(String(bundle.messages["studio.sideChat.sessionRequired"]), /^Sign in again/)
  assert.match(String(bundle.messages["studio.sideChat.accessDenied"]), /^Ask the project owner/)
  assert.match(String(bundle.messages["studio.sideChat.rateLimited"]), /^Wait a moment/)
  assert.match(String(bundle.messages["studio.sideChat.connectionLost"]), /^Check your connection/)
})
