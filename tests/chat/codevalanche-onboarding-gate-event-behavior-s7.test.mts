import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"

import ts from "typescript"

import { CODEVALANCHE_STUDIO_OPEN_SETUP_GUIDE_EVENT } from "../../app/studio/_components/codevalancheStudioComposerFirstRun.ts"
import { isCodevalancheOnboardingSlideId } from "../../lib/desktop/onboarding/codevalancheOnboardingSteps.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const GATE = path.join(ROOT, "app/studio/_components/onboarding/CodevalancheOnboardingGate.tsx")
const SETTINGS = path.join(ROOT, "app/studio/_components/CodevalancheStudioSettingsDialog.tsx")

async function sourceTree(file: string) {
  const source = await fs.readFile(file, "utf8")
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
}

async function resolveImportedFile(from: string, specifier: string) {
  const base = specifier.startsWith("@/")
    ? path.join(ROOT, specifier.slice(2))
    : path.resolve(path.dirname(from), specifier)
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
    if (await fs.stat(candidate).then((stat) => stat.isFile(), () => false)) return candidate
  }
  throw new Error(`Cannot resolve ${specifier} from ${from}`)
}

/** Follow the value, not its source-file spelling; S7 may move it to a contract. */
async function resolveStringBinding(file: string, name: string, seen = new Set<string>()): Promise<string> {
  const identity = `${file}:${name}`
  assert.ok(!seen.has(identity), `event binding cycle: ${identity}`)
  seen.add(identity)
  const tree = await sourceTree(file)
  for (const statement of tree.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name) continue
        if (declaration.initializer && ts.isStringLiteralLike(declaration.initializer)) return declaration.initializer.text
        if (declaration.initializer && ts.isIdentifier(declaration.initializer)) {
          return resolveStringBinding(file, declaration.initializer.text, seen)
        }
      }
    }
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)
      && statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)) {
      for (const imported of statement.importClause.namedBindings.elements) {
        if (imported.name.text !== name) continue
        const source = await resolveImportedFile(file, statement.moduleSpecifier.text)
        return resolveStringBinding(source, imported.propertyName?.text ?? imported.name.text, seen)
      }
    }
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
      && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const exported of statement.exportClause.elements) {
        if (exported.name.text !== name) continue
        const source = await resolveImportedFile(file, statement.moduleSpecifier.text)
        return resolveStringBinding(source, exported.propertyName?.text ?? exported.name.text, seen)
      }
    }
  }
  throw new Error(`No string binding ${name} in ${file}`)
}

function findNode(tree: ts.SourceFile, accepts: (node: ts.Node) => boolean) {
  let found: ts.Node | null = null
  const visit = (node: ts.Node) => {
    if (found) return
    if (accepts(node)) { found = node; return }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(found, `shipping callback absent from ${tree.fileName}`)
  return found
}

function collectNodes(node: ts.Node, accepts: (candidate: ts.Node) => boolean): ts.Node[] {
  const found: ts.Node[] = []
  const visit = (candidate: ts.Node) => {
    if (accepts(candidate)) found.push(candidate)
    ts.forEachChild(candidate, visit)
  }
  visit(node)
  return found
}

async function eventName(file: string, expression: ts.Expression): Promise<string> {
  if (ts.isStringLiteralLike(expression)) return expression.text
  assert.ok(ts.isIdentifier(expression), `event name must be a literal or imported binding in ${file}`)
  return resolveStringBinding(file, expression.text)
}

function eventBinding(expression: ts.Expression, value: string): Record<string, string> {
  return ts.isIdentifier(expression) ? { [expression.text]: value } : {}
}

function evaluate<T>(tree: ts.SourceFile, declaration: string, name: string, bindings: Record<string, unknown>): T {
  const compiled = ts.transpileModule(`${declaration}\n${name};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  return Function(...Object.keys(bindings), `${compiled}\nreturn ${name}`)(...Object.values(bindings)) as T
}

class DetailEvent extends Event {
  readonly detail: unknown
  constructor(type: string, init?: { detail?: unknown }) { super(type); this.detail = init?.detail }
}

test("an explicit setup reopen keeps same-session progress stale when settings returns 502", async () => {
  const gate = await sourceTree(GATE)
  const declaration = findNode(gate, (node) => ts.isFunctionDeclaration(node)
    && node.name?.text === "readCodevalancheOnboardingGateRecord") as ts.FunctionDeclaration
  const confirmed = { progress: { currentStepId: "import", status: "dismissed" } }
  const read = evaluate<() => Promise<Record<string, any>>>(gate, declaration.getText(gate),
    "readCodevalancheOnboardingGateRecord", {
      fetchCodevalancheDesktopSettings: async () => ({
        ok: false, source: "default", settings: { providers: [] }, error: "settings_request_failed_http_502_bad_gateway",
      }),
      getCodevalancheSessionSnapshot: () => ({ sessionGeneration: 1, session: { tenantId: "tenant-a", userId: "owner" } }),
      readLastConfirmedCodevalancheOnboardingRecord: () => ({ onboarding: confirmed, observedAt: "2026-09-29T09:00:00.000Z" }),
      createDefaultCodevalancheOnboardingSettings: () => ({ progress: { currentStepId: "welcome" } }),
      readCodevalancheOnboardingSettings: () => { throw new Error("502 must not be read as confirmed settings") },
    })
  const result = await read()
  assert.equal(result.onboarding.progress.currentStepId, "import")
  assert.equal(result.freshness, "stale")
  assert.equal(result.authority, "unavailable", "stale display never grants launch authority")
})

test("a delayed setup Gate read from account A cannot publish after account B takes over", async () => {
  const gate = await sourceTree(GATE)
  const declaration = findNode(gate, (node) => ts.isFunctionDeclaration(node)
    && node.name?.text === "readCodevalancheOnboardingGateRecord") as ts.FunctionDeclaration
  let generation = 1
  let tenantId = "tenant-a"
  let finishRead!: (value: unknown) => void
  const read = evaluate<() => Promise<Record<string, any> | null>>(gate, declaration.getText(gate),
    "readCodevalancheOnboardingGateRecord", {
      fetchCodevalancheDesktopSettings: () => new Promise((resolve) => { finishRead = resolve }),
      getCodevalancheSessionSnapshot: () => ({ sessionGeneration: generation, session: { tenantId, userId: "owner" } }),
      readLastConfirmedCodevalancheOnboardingRecord: () => null,
      readCodevalancheOnboardingSettings: (settings: { onboarding: unknown }) => settings.onboarding,
      createDefaultCodevalancheOnboardingSettings: () => ({ progress: { currentStepId: "welcome" } }),
    })
  const pending = read()
  generation = 2
  tenantId = "tenant-b"
  finishRead({ ok: true, source: "file", settings: { providers: [], onboarding: { progress: { currentStepId: "import" } } } })
  assert.equal(await pending, null)
})

test("S7: composer and Settings open the Gate's event, preserving close, focus and return handoff", async () => {
  const gate = await sourceTree(GATE)
  const settings = await sourceTree(SETTINGS)
  const listener = findNode(gate, (node) => ts.isCallExpression(node) && node.expression.getText(gate) === "useEffect"
    && node.getText(gate).includes("setRequestedSlideId") && node.getText(gate).includes("addEventListener")) as ts.CallExpression
  const listenerName = findNode(listener, (node) => ts.isCallExpression(node)
    && node.expression.getText(gate) === "window.addEventListener") as ts.CallExpression
  const eventArg = listenerName.arguments[0]!
  const gateEvent = await eventName(GATE, eventArg)
  assert.equal(gateEvent, CODEVALANCHE_STUDIO_OPEN_SETUP_GUIDE_EVENT)

  const events = new EventTarget()
  const order: string[] = []
  const walk = { open: false, requested: false, slide: null as string | null, returnToSettings: { current: false }, left: { current: true } }
  const gateEffect = evaluate<() => () => void>(gate, `const selected = ${listener.arguments[0]!.getText(gate)}`, "selected", {
    window: events, ...eventBinding(eventArg, gateEvent),
    readCodevalancheOnboardingGateRecord: async () => ({ onboarding: { progress: { currentStepId: "models" } } }),
    setRecord: () => { order.push("gate:record") },
    returnToSettings: walk.returnToSettings, leftThisSession: walk.left, walkRevision: { current: 0 },
    setRequestedSlideId: (value: string | null) => { walk.slide = value },
    setRequested: (value: boolean) => { walk.requested = value },
    setOpen: (value: boolean) => { walk.open = value; order.push("gate:open") },
    isCodevalancheOnboardingSlideId,
  })
  const stopGate = gateEffect()

  events.dispatchEvent(new DetailEvent(CODEVALANCHE_STUDIO_OPEN_SETUP_GUIDE_EVENT, { detail: { slideId: "models" } }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(walk.open, true)
  assert.equal(walk.requested, true)
  assert.equal(walk.slide, "models")
  assert.equal(walk.left.current, false)

  const settingsEffect = findNode(settings, (node) => ts.isCallExpression(node) && node.expression.getText(settings) === "useEffect"
    && node.getText(settings).includes("handingOffToGuide.current")
    && node.getText(settings).includes("onOpenChange(false)")) as ts.CallExpression
  const settingsListener = findNode(settingsEffect, (node) => ts.isCallExpression(node)
    && node.expression.getText(settings) === "window.addEventListener") as ts.CallExpression
  const settingsCloseArg = settingsListener.arguments[0]!
  const settingsCloseEvent = await eventName(SETTINGS, settingsCloseArg)
  const handingOffToGuide = { current: false }
  const closeSettings = evaluate<() => () => void>(settings, `const selected = ${settingsEffect.arguments[0]!.getText(settings)}`, "selected", {
    window: events, handingOffToGuide, ...eventBinding(settingsCloseArg, settingsCloseEvent),
    input: { open: true, onOpenChange: (open: boolean) => { if (!open) order.push("settings:closed") } },
  })
  const stopSettings = closeSettings()
  const request = findNode(gate, (node) => ts.isFunctionDeclaration(node)
    && node.name?.text === "requestCodevalancheOnboardingWalk") as ts.FunctionDeclaration
  const requestEvents = collectNodes(request, (node) => ts.isNewExpression(node)
    && node.expression.getText(gate) === "CustomEvent") as ts.NewExpression[]
  assert.equal(requestEvents.length, 2, "Settings handoff closes Settings, then opens the Gate")
  const requestCloseArg = requestEvents[0]!.arguments?.[0]
  const requestOpenArg = requestEvents[1]!.arguments?.[0]
  assert.ok(requestCloseArg && requestOpenArg)
  assert.equal(await eventName(GATE, requestCloseArg), settingsCloseEvent)
  assert.equal(await eventName(GATE, requestOpenArg), gateEvent)
  const requestWalk = evaluate<(detail: { returnToSettings: boolean }) => void>(gate,
    request.getText(gate).replace(/^export\s+/u, ""), "requestCodevalancheOnboardingWalk", {
      window: events, CustomEvent: DetailEvent,
      ...eventBinding(requestCloseArg, settingsCloseEvent), ...eventBinding(requestOpenArg, gateEvent),
    })
  requestWalk({ returnToSettings: true })
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(order.indexOf("settings:closed") >= 0 && order.indexOf("settings:closed") < order.lastIndexOf("gate:open"))
  assert.equal(walk.returnToSettings.current, true)

  const closeFocus = findNode(settings, (node) => ts.isJsxAttribute(node)
    && node.name.text === "onCloseAutoFocus") as ts.JsxAttribute
  assert.ok(closeFocus.initializer && ts.isJsxExpression(closeFocus.initializer) && closeFocus.initializer.expression)
  let focused = 0
  let prevented = 0
  const focusHandler = evaluate<(event: { preventDefault: () => void }) => void>(settings,
    `const selected = ${closeFocus.initializer.expression.getText(settings)}`, "selected", {
      handingOffToGuide,
      input: { returnFocusRef: { current: { isConnected: true, focus: () => { focused++ } } } },
    })
  focusHandler({ preventDefault: () => { prevented++ } })
  assert.equal(prevented, 1)
  assert.equal(focused, 0, "handoff must not return focus behind the Gate")
  handingOffToGuide.current = false
  focusHandler({ preventDefault: () => { prevented++ } })
  assert.equal(prevented, 2)
  assert.equal(focused, 1, "an ordinary Settings close still restores focus")
  handingOffToGuide.current = true

  const closeDeclaration = findNode(gate, (node) => ts.isVariableDeclaration(node)
    && node.name.getText(gate) === "close") as ts.VariableDeclaration
  assert.ok(closeDeclaration.initializer)
  const returnEvent = findNode(closeDeclaration, (node) => ts.isNewExpression(node)
    && node.expression.getText(gate) === "CustomEvent") as ts.NewExpression
  const returnArg = returnEvent.arguments?.[0]
  assert.ok(returnArg)
  const returnEventName = await eventName(GATE, returnArg)
  assert.equal(returnEventName, "codevalanche-studio-open-settings")
  const closeWalk = evaluate<(reason: string) => void>(gate,
    `const selected = ${closeDeclaration.initializer.getText(gate)}`, "selected", {
      useCallback: (fn: unknown) => fn, window: events, CustomEvent: DetailEvent,
      ...eventBinding(returnArg, returnEventName),
      returnToSettings: walk.returnToSettings, leftThisSession: walk.left, walkRevision: { current: 0 },
      chosenProjectId: { current: null }, openProjectDraft: () => assert.fail("no project was chosen in this walk"),
      setOpen: (value: boolean) => { walk.open = value },
      setRequested: (value: boolean) => { walk.requested = value },
      setRequestedSlideId: (value: string | null) => { walk.slide = value },
    })
  let reopened: unknown = null
  events.addEventListener(returnEventName, (event) => { reopened = (event as DetailEvent).detail })
  closeWalk("resume_later")
  assert.deepEqual(reopened, { section: "setupGuide" })
  assert.equal(walk.open, false)
  assert.equal(walk.requested, false)
  assert.equal(walk.returnToSettings.current, false)
  assert.equal(walk.left.current, true)

  stopSettings()
  stopGate()
})
