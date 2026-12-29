import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import ts from "typescript"
import { shellRepliesFile } from "./desktop-host-shell-replies.mjs"
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

export const windowEventsOutput = "lib/generated/contracts/desktop-host/window-events.ts"
const need = (ok, where) => {
  if (!ok) throw Error("Window event contract: " + where)
  return ok
}
const compact = input => input.replace(/"(?:\\.|[^"\\])*"|\s+/gu, token => token.startsWith('"') ? token : "")
const once = (source, part) => need(source.split(compact(part)).length === 2, part)
const quote = JSON.stringify

// Private Rust fields (including session_context) never become renderer data.
// Parse the enum, its kind() arms and its actual JSON arms independently.
function inboxRows(source) {
  function block(from, end) {
    const pieces = source.split(compact(from))
    need(pieces.length === 2 && pieces[1].includes(end), from)
    return pieces[1].split(end)[0]
  }
  const fields = block("pub enum InboxMessage {", "}implInboxMessage")
  const kinds = block("pub fn kind(&self) -> &'static str { match self {", "}}")
  const json = block("fn to_json(&self) -> serde_json::Value { match self {", "}}")
  const definitions = new Map(), tags = new Map(), entries = []
  const left = fields.replace(/(\w+)(?:\{([^}]*)\})?,/gu, (_, name, args) => {
    need(!definitions.has(name), name)
    definitions.set(name, args ?? "")
    return ""
  })
  const rest = kinds.replace(/InboxMessage::(\w+)(\{\.\.\})?=>"([a-z-]+)",/gu, (_, name, pattern, tag) => {
    need(definitions.has(name) && !tags.has(name) && !!pattern === !!definitions.get(name), name + " kind")
    tags.set(name, tag)
    return ""
  })
  const checks = {
    Open: ["href:String", "open", { href: "href" }],
    NewConversation: ["", "new-conversation", {}],
    QuickAsk: ["text:String", "quick-ask", { text: "text" }],
    TerminalConversation: ["workspace_id:String,conversation_id:String,text:String,session_context:Uuid", "terminal-conversation",
      { workspaceId: "workspace_id", conversationId: "conversation_id", text: "text" }],
    JournalReady: ["revision:Uuid", "journal-ready", { journalVerificationRevision: "revision.to_string()" }],
  }
  const tail = json.replace(/InboxMessage::(\w+)(?:\{([^}]*)\})?=>json!\(\{([^}]*)\}\),/gu, (_, name, args, value) => {
    need(Object.hasOwn(checks, name), "unknown " + name)
    const [types, policy, keys] = checks[name]
    const parameters = types.split(",").map(field => field.split(":")[0]).map(field => field === "session_context" ? ".." : field)
    need(definitions.get(name) === types && parameters.join(",") === (args ?? ""), name + " fields")
    const [kind, ...body] = value.split(",")
    const tag = tags.get(name)
    need(tag === policy && (kind === '"kind":' + quote(tag) || kind === '"kind":self.kind()'), name + " wire kind")
    const names = body.map(pair => {
      const match = need(/^"(\w+)":(.+)$/u.exec(pair), name + " field")
      need(Object.hasOwn(keys, match[1]) && keys[match[1]] === match[2], name + " " + pair)
      return match[1]
    })
    need(names.length === Object.keys(keys).length && new Set(names).size === names.length, name + " keys")
    need(!entries.some(entry => entry.tag === tag), name + " duplicate")
    entries.push({ tag, names })
    return ""
  })
  need(!left && !rest && !tail && definitions.size === 5 && tags.size === 5 && entries.length === 5, "incomplete InboxMessage")
  return entries
}

function native(read) {
  const root = "desktop/src-tauri/src/"
  const quick = read(root + "desktop_integration/quick_ask.rs")
  const inbox = read(root + "desktop_integration/studio_inbox.rs")
  const close = read(root + "window/close_gate.rs")
  const clean = source => compact(stripRustComments(source).split("#[cfg(test)]")[0])
  const text = (input, symbol, pattern = /^codevalanche-[a-z-]+$/u) => {
    const entry = readRustConstant(input, symbol)
    need(entry.type === "&str" && pattern.test(entry.value), symbol)
    return entry.value
  }
  const terminal = clean(read(root + "proxy/terminal.rs"))
  const bound = pattern => {
    const matches = [...terminal.matchAll(pattern)]
    const value = Number(matches[0]?.[1].replaceAll("_", ""))
    need(matches.length === 1 && Number.isSafeInteger(value) && value > 0, "terminal bound")
    return value
  }
  const terminalScalars = bound(/text\.chars\(\)\.count\(\)<=([\d_]+)/gu)
  const idBytes = bound(/value\.len\(\)<=([\d_]+)/gu)
  once(terminal, `fn id(value: &str) -> bool { !value.is_empty() && value.len() <= ${idBytes} && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b,b'_'|b'-'|b'.'|b':')) && value != "." && value != ".." }`)
  once(terminal, '["workspaceId","conversationId"].iter().all(|key| object.get(*key).and_then(Value::as_str).is_some_and(id))')
  once(terminal, 'object.get("text").is_none_or(|value| value.as_str().is_some_and(|text| !text.trim().is_empty() && text.chars().count() <=')
  const { dom } = JSON.parse(read(shellRepliesFile))
  const shownEvent = dom.quickAskShown.split("new ")[1].split("(")[0]
  const requestedEvent = dom.closeRequested.split("new ")[1].split("(")[0]
  const shown = text(quick, "SHOWN_EVENT")
  const received = text(inbox, "INBOX_EVENT")
  const requested = text(close, "CLOSE_REQUESTED_EVENT")
  need(new Set([shown, received, requested]).size === 3, "duplicate signal")
  const queue = text(inbox, "INBOX_GLOBAL", /^__[a-zA-Z0-9_]+$/u)
  const max = readRustConstant(quick, "MAX_TEXT_CHARS")
  need(max.type === "usize" && max.value > 0 && Number.isSafeInteger(max.value), "MAX_TEXT_CHARS")
  const q = clean(quick), i = clean(inbox), c = clean(close)
  once(q, "if text.trim().is_empty() || text.chars().count() > MAX_TEXT_CHARS { return QuickAskNavigation::Refuse; } QuickAskNavigation::Send(text)")
  once(q, "if let Some(window) = app.get_webview_window(QUICK_ASK_LABEL) { let in_front =")
  once(q, 'fn shown_script() -> String { format!("window.dispatchEvent(new ' + shownEvent + '(\'{SHOWN_EVENT}\'))") }')
  once(q, "window.eval(shown_script())")
  once(c, 'fn close_requested_script() -> String { format!("window.dispatchEvent(new ' + requestedEvent + '(\'{CLOSE_REQUESTED_EVENT}\'))") }')
  once(c, "app.get_webview_window(crate::MAIN_STUDIO_LABEL) { Some(studio) => studio.eval(close_requested_script())")
  once(i, "let literal = message.to_json().to_string().replace(")
  once(i, 'format!("(function(m){{try{{var w=window;var q=w.{INBOX_GLOBAL};if(!Array.isArray(q)){{q=[];w.{INBOX_GLOBAL}=q;}}q.push(m);w.dispatchEvent(new CustomEvent(\'{INBOX_EVENT}\'));}}catch(e){{}}}})({literal});")')
  once(i, "app.get_webview_window(crate::MAIN_STUDIO_LABEL) { let _ = studio.eval(delivery_script(message));")
  once(i, "let message = delivery_script(&InboxMessage::JournalReady { revision });")
  for (const code of [q, i, c]) need(code.split("dispatchEvent(").length === 2, "unexpected dispatch")
  return { shown, requested, shownEvent, requestedEvent, received, queue, terminalScalars, idBytes, limit: max.value, entries: inboxRows(i) }
}

export function renderWindowEvents(read) {
  const { shown, requested, shownEvent, requestedEvent, received, queue, terminalScalars, idBytes, limit, entries } = native(read)
  const signalType = event => event === "CustomEvent" ? "CustomEvent<null>" : "Event & { readonly detail?: never }"
  const variants = entries.map(({ tag, names }) => '  | { readonly kind: ' + quote(tag)
    + names.map(key => "; readonly " + key + ": string").join("") + " }")
  const branches = entries.map(({ tag, names }) => {
    const keys = ["kind", ...names]
    const start = "    case " + quote(tag) + ": {"
    const guards = ["Object.keys(value).length !== " + keys.length, ...names.map(key => '!Object.hasOwn(value, "' + key + '")')]
    let checks = ""
    if (tag === "open") guards.push("!policy.href(value.href)")
    if (tag === "quick-ask") guards.push("!validQuickAskText(value.text)")
    if (tag === "terminal-conversation") guards.push("!terminalId(value.workspaceId)", "!terminalId(value.conversationId)", "!scalarText(value.text, " + terminalScalars + ")")
    if (tag === "journal-ready") checks = "      const revision = policy.revision(value.journalVerificationRevision)\n      if (!revision) return null\n"
    const fields = keys.map(key => key + ": " + (key === "journalVerificationRevision" ? "revision" : "value." + key))
    return start + "\n      if (" + guards.join("\n        || ") + ") return null\n" + checks + "      return { " + fields.join(", ") + " }\n    }"
  })
  return [
    "// Generated by scripts/contracts/generate-window-events.mjs from Rust. Do not edit.",
    "export const CODEVALANCHE_QUICK_ASK_SHOWN_EVENT = " + quote(shown),
    "export const CODEVALANCHE_DESKTOP_SHELL_INBOX_EVENT = " + quote(received),
    "export const CODEVALANCHE_DESKTOP_SHELL_INBOX_GLOBAL = " + quote(queue),
    "export const CODEVALANCHE_DESKTOP_CLOSE_REQUESTED_EVENT = " + quote(requested),
    "export const CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS = " + limit,
    "",
    "// Rust str::trim uses Unicode White_Space. Unpaired surrogates cannot cross as UTF-8.",
    'function fits(value: unknown, limit: number): value is string {',
    '  if (typeof value !== "string" || value.length > limit * 2) return false',
    '  let count = 0',
    '  for (const scalar of value) if (++count > limit || /\\p{Cs}/u.test(scalar)) return false',
    '  return true',
    '}',
    'const scalarText = (value: unknown, limit: number): value is string => fits(value, limit) && /\\P{White_Space}/u.test(value)',
    'export const quickAskDraftFits = (value: string) => fits(value, CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS)',
    'export const validQuickAskText = (value: unknown) => scalarText(value, CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS)',
    'const terminalId = (value: unknown): value is string =>',
    '  typeof value === "string" && value.length <= ' + idBytes + ' && /^[A-Za-z0-9_.:-]+$/u.test(value) && value !== "." && value !== ".."',
    "",
    "declare global {",
    "  interface WindowEventMap {",
    "    [CODEVALANCHE_QUICK_ASK_SHOWN_EVENT]: " + signalType(shownEvent),
    "    [CODEVALANCHE_DESKTOP_CLOSE_REQUESTED_EVENT]: " + signalType(requestedEvent),
    "  }",
    "}",
    "",
    "// A notification wakes the listener. It never carries a message in detail.",
    "const wake = (name: string, custom: boolean) => (receive: () => void) => (event: Event) => {",
    "  if (event.type !== name || event.bubbles || event.cancelable || event.composed) return",
    '  if (custom ? event instanceof CustomEvent && event.detail === null : event instanceof Event && !("detail" in event)) receive()',
    "}",
    "export const onQuickAskShown = wake(CODEVALANCHE_QUICK_ASK_SHOWN_EVENT, " + (shownEvent === "CustomEvent") + ")",
    "export const onDesktopInbox = wake(CODEVALANCHE_DESKTOP_SHELL_INBOX_EVENT, true)",
    "export const onDesktopCloseRequest = wake(CODEVALANCHE_DESKTOP_CLOSE_REQUESTED_EVENT, " + (requestedEvent === "CustomEvent") + ")",
    "",
    "export type DesktopInboxEntry =",
    ...variants,
    "",
    "type InboxPolicy = {",
    "  href(value: unknown): value is string",
    "  revision(value: unknown): string | undefined",
    "}",
    "const record = (value: unknown): value is Record<string, unknown> =>",
    '  !!value && typeof value === "object" && !Array.isArray(value)',
    "",
    "export function readWindowInboxEntry(value: unknown, policy: InboxPolicy): DesktopInboxEntry | null {",
    '  if (!record(value) || !Object.hasOwn(value, "kind")) return null',
    "  switch (value.kind) {",
    ...branches,
    "    default: return null",
    "  }",
    "}",
    "",
  ].join("\n")
}

// Require the screen to use the generated callback, not just mention the
// event string. Ignore comments, imported aliases and unrelated literals.
function screen(text, file) {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  need(!tree.parseDiagnostics.length, file)
  const nodes = []
  function visit(node) {
    nodes.push(node)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  const code = node => compact(node.getText(tree))
  const one = (accept, label) => {
    const matches = nodes.filter(accept)
    need(matches.length === 1, file + " " + label)
    return matches[0]
  }
  return {
    named(from, name, exported = false) {
      one(node => (exported ? ts.isExportDeclaration(node) : ts.isImportDeclaration(node))
        && node.moduleSpecifier?.text === from
        && (exported ? node.exportClause : node.importClause?.namedBindings)?.elements
          ?.some(item => !item.propertyName && item.name.text === name && !item.isType)
        && !node.isTypeOnly && !node.importClause?.isTypeOnly, name)
    },
    variable(name, expected) {
      const item = one(node => ts.isVariableDeclaration(node) && code(node.name) === name, name)
      need(item.initializer && code(item.initializer) === compact(expected), name + " consumer")
    },
    draft() {
      const field = one(node => ts.isJsxSelfClosingElement(node) && code(node.tagName) === "Textarea", "Quick Ask input")
      const attributes = field.attributes.properties
      need(!attributes.some(attr => !attr.name || code(attr.name) === "maxLength"), "Quick Ask must count scalars")
      const change = attributes.find(attr => code(attr.name) === "onChange")
      need(change && code(change) === compact("onChange={(event) => { if (composition.current || quickAskDraftFits(event.target.value)) { setRefusedLength(0); setText(event.target.value) } }}"), "Quick Ask editing limit")
    },
    handler(name, callback) {
      for (const verb of ["add", "remove"]) {
        const method = "window." + verb + "EventListener"
        const node = one(item => ts.isCallExpression(item) && code(item.expression) === method
          && item.arguments.length && code(item.arguments[0]) === name, "Unpaired DOM event " + name)
        need(code(node) === method + "(" + name + "," + callback + ")", "Unpaired DOM event " + name)
      }
    },
    body(name) {
      return code(one(node => ts.isFunctionDeclaration(node) && node.name?.text === name, name).body)
    },
  }
}

export function projectWindowEvents(read, bindings) {
  // Archived inventories still report all three gaps. A current tree with
  // a missing projection cannot qualify for the zero-gap guard.
  if (bindings.every(([, , model, alias]) => read(model).includes("const " + alias + ' = "'))) return null
  const contract = native(read)
  need(read(windowEventsOutput) === renderWindowEvents(read), "stale " + windowEventsOutput)
  const roles = {
    SHOWN_EVENT: [contract.shown, "onQuickAskShown", "onShown", contract.shownEvent, "QUICK_ASK_LABEL"],
    INBOX_EVENT: [contract.received, "onDesktopInbox", "onInbox", "CustomEvent", "MAIN_STUDIO_LABEL"],
    CLOSE_REQUESTED_EVENT: [contract.requested, "onDesktopCloseRequest", "onCloseRequested", contract.requestedEvent, "MAIN_STUDIO_LABEL"],
  }
  const result = new Map()
  for (const [, symbol, model, alias, view] of bindings) {
    const [name, bind, callback, event, target] = need(roles[symbol], symbol)
    need(!result.has(symbol), "duplicate " + symbol)
    const close = symbol === "CLOSE_REQUESTED_EVENT"
    const from = close ? "./codevalancheStudioQuitGateModel.ts" : "@/lib/desktop/codevalancheDesktopQuickAsk"
    const generated = (close ? "../../../lib/" : "../") + "generated/contracts/desktop-host/window-events.ts"
    const client = screen(read(view), view)
    const adapter = screen(read(model), model)
    for (const token of [alias, bind]) {
      adapter.named(generated, token, true)
      client.named(from, token)
    }
    client.handler(alias, callback)
    if (close) client.variable(callback, bind + "(() => gate.onCloseRequested())")
    if (symbol === "SHOWN_EVENT") {
      const path = "app/studio/_components/CodevalancheQuickAskSurface.tsx"
      const field = screen(read(path), path)
      field.named(from, "quickAskDraftFits")
      field.draft()
      adapter.named(generated, "quickAskDraftFits", true)
      adapter.named(generated, "validQuickAskText")
      once(adapter.body("buildCodevalancheQuickAskSendHref"), "if (!validQuickAskText(text)) return null")
    }
    if (symbol === "SHOWN_EVENT") client.variable(callback, bind + "(() => { fieldRef.current?.focus() fieldRef.current?.select() })")
    if (symbol === "INBOX_EVENT") {
      client.variable(callback, bind + "(drain)")
      client.named(from, "drainCodevalancheDesktopShellInbox")
      client.variable("drain", "() => { for (const message of drainCodevalancheDesktopShellInbox()) { if (message.kind === \"journal-ready\") getStateNotificationClient().notifyJournalVerified(message.journalVerificationRevision) else handlerRef.current(message) } }")
      once(client.body("useCodevalancheDesktopShellInbox"), "window.addEventListener(" + alias + ", onInbox) drain()")
      adapter.named(generated, "readWindowInboxEntry")
      adapter.named(generated, "CODEVALANCHE_DESKTOP_SHELL_INBOX_GLOBAL")
      const body = adapter.body("readCodevalancheDesktopShellInboxMessage")
      need(body === "{returnreadWindowInboxEntry(value,inboxPolicy)}", "unvalidated inbox consumer")
      const drain = adapter.body("drainCodevalancheDesktopShellInbox")
      once(drain, "const queue = globalLike[CODEVALANCHE_DESKTOP_SHELL_INBOX_GLOBAL]")
      once(drain, "const taken = queue.splice(0, queue.length) return taken.map((entry) => readCodevalancheDesktopShellInboxMessage(entry))")
    }
    result.set(symbol, { kind: "generated-window-event", name, target, event, detail: event === "Event" ? "absent" : "null",
      payload: symbol === "INBOX_EVENT" ? { queue: contract.queue, variants: contract.entries, quickAskScalars: contract.limit,
        terminalScalars: contract.terminalScalars, terminalIdBytes: contract.idBytes } : "none",
      file: windowEventsOutput, listener: bind })
  }
  need(result.size === Object.keys(roles).length, "incomplete window event registry")
  return result
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const path = file => new URL("../../" + file, import.meta.url)
  const read = file => readFileSync(path(file), "utf8").replaceAll("\r", "")
  const output = renderWindowEvents(read)
  if (process.argv.includes("--check")) need(read(windowEventsOutput) === output, "stale " + windowEventsOutput)
  else writeFileSync(path(windowEventsOutput), output)
}
