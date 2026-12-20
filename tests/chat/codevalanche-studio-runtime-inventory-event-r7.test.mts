import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { selectCodevalancheStudioStartHarness } from "../../app/studio/_components/codevalancheStudioStartHarnessModel.ts"

const require = createRequire(import.meta.url)
const ts = require("typescript") as typeof import("typescript")
const SHELL = path.join(process.cwd(), "app/studio/_components/useCodevalancheStudioRuntimeInventory.ts")
const CONTAINER = path.join(process.cwd(), "app/studio/_components/containers/useAgentChatNativePermissionState.ts")

async function sourceExpression(file: string, accepts: (node: import("typescript").Node) => boolean): Promise<string | null> {
  const source = await fs.readFile(file, "utf8")
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let found: string | null = null
  function visit(node: import("typescript").Node) {
    if (found !== null) return
    if (accepts(node)) {
      if (ts.isVariableDeclaration(node) && node.initializer) found = node.initializer.getText(parsed)
      else if (ts.isCallExpression(node) && node.arguments[0]) found = node.arguments[0].getText(parsed)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return found
}

function evaluate(expression: string, context: Record<string, unknown>): (...args: unknown[]) => unknown {
  const compiled = ts.transpileModule(`const selected = ${expression}; selected;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  return runInNewContext(compiled, context) as (...args: unknown[]) => unknown
}

test("R7: a Shell inventory event makes a newly installed runtime available in the mounted picker without fetch", async () => {
  const target = new EventTarget()
  class InventoryEvent extends Event {
    detail: unknown
    constructor(type: string, init: { detail: unknown }) { super(type); this.detail = init.detail }
  }
  const absent = { providers: [] }
  const present = {
    providers: [{
      providerId: "codex", effectiveReadiness: { status: "ready" },
      cli: { cliId: "codex", label: "Codex", state: "ready", detectedVersion: "1.0", executablePath: "C:/codex.exe" },
    }],
  }
  let shellState = { loaded: true, inventory: absent }
  let pickerState = { loaded: true, inventory: absent }
  let fetches = 0
  let mounts = 0
  const context = {
    window: target, CustomEvent: InventoryEvent, active: true,
    setRuntimeInventory: (update: (state: typeof shellState) => typeof shellState) => {
      shellState = update(shellState)
    },
  }
  const listenerExpression = await sourceExpression(CONTAINER, (node) =>
    ts.isCallExpression(node) && node.expression.getText().endsWith("useEffect") &&
    node.getText().includes("codevalanche:runtime-inventory-changed"))
  const cleanup = listenerExpression ? evaluate(listenerExpression, {
    window: target, CustomEvent: InventoryEvent,
    runtimeInventoryEventGenerationRef: { current: 0 },
    fetch: () => { fetches++; throw new Error("unexpected inventory fetch") },
    setRuntimeInventory: (update: typeof pickerState | ((state: typeof pickerState) => typeof pickerState)) => {
      pickerState = typeof update === "function" ? update(pickerState) : update
    },
  })() : undefined
  mounts++
  assert.equal(selectCodevalancheStudioStartHarness(pickerState as never).state, "none")
  const keepExpression = await sourceExpression(SHELL, (node) =>
    ts.isVariableDeclaration(node) && node.name.getText() === "keep" &&
    node.getText().includes("setRuntimeInventory"))
  assert.ok(keepExpression, "Shell inventory keeper must exist")
  evaluate(keepExpression, context)({ inventory: present })
  assert.equal(shellState.inventory, present)
  assert.equal(selectCodevalancheStudioStartHarness(pickerState as never).state, "detected")
  assert.equal(mounts, 1)
  assert.equal(fetches, 0)
  if (typeof cleanup === "function") cleanup()
  target.dispatchEvent(new InventoryEvent("codevalanche:runtime-inventory-changed", {
    detail: { loaded: true, inventory: absent },
  }))
  assert.equal(pickerState.inventory, present, "unmounted picker must remove its inventory listener")
})

test("R7: delayed initial warmup cannot replace a newer runtime inventory event", async () => {
  const target = new EventTarget()
  class InventoryEvent extends Event {
    detail: unknown
    constructor(type: string, init: { detail: unknown }) { super(type); this.detail = init.detail }
  }
  const absent = { providers: [] }
  const present = {
    providers: [{ providerId: "codex", effectiveReadiness: { status: "ready" },
      cli: { cliId: "codex", label: "Codex", state: "ready", detectedVersion: "1.0", executablePath: "C:/codex.exe" } }],
  }
  let pickerState = { loaded: false, inventory: absent }
  let releaseWarmup: (value: unknown) => void = () => {}
  const oldWarmup = new Promise((resolve) => { releaseWarmup = resolve })
  const eventGeneration = { current: 0 }
  const context = {
    window: target, CustomEvent: InventoryEvent,
    runtimeInventoryEventGenerationRef: eventGeneration,
    setRuntimeInventory: (update: typeof pickerState | ((state: typeof pickerState) => typeof pickerState)) => {
      pickerState = typeof update === "function" ? update(pickerState) : update
    },
    scheduleCodevalancheDesktopRuntimeInventoryAfterFirstPaint: (callback: () => void) => { callback(); return () => {} },
    runAfterCodevalancheStudioBootAdmission: () => oldWarmup,
    warmCodevalancheDesktopRuntimeInventory: () => { throw new Error("warmup should use the deferred result") },
  }
  const listenerSource = await sourceExpression(CONTAINER, (node) =>
    ts.isCallExpression(node) && node.expression.getText() === "useEffect" &&
    node.getText().includes("codevalanche:runtime-inventory-changed"))
  const warmupSource = await sourceExpression(CONTAINER, (node) =>
    ts.isCallExpression(node) && node.expression.getText() === "useEffect" &&
    node.getText().includes("runAfterCodevalancheStudioBootAdmission") &&
    node.getText().includes("warmCodevalancheDesktopRuntimeInventory"))
  assert.ok(listenerSource && warmupSource)
  const stopListening = evaluate(listenerSource, context)() as () => void
  const stopWarmup = evaluate(warmupSource, { ...context })() as () => void
  target.dispatchEvent(new InventoryEvent("codevalanche:runtime-inventory-changed", {
    detail: { loaded: true, inventory: present },
  }))
  assert.equal(selectCodevalancheStudioStartHarness(pickerState as never).state, "detected")
  releaseWarmup({ inventory: absent })
  await oldWarmup
  assert.equal(selectCodevalancheStudioStartHarness(pickerState as never).state, "detected")
  stopWarmup()
  stopListening()
})

test("R7: Shell ignores an old warm snapshot after a newer refresh in both inventory views", async () => {
  const target = new EventTarget()
  class InventoryEvent extends Event {
    detail: unknown
    constructor(type: string, init: { detail: unknown }) { super(type); this.detail = init.detail }
  }
  const absent = { providers: [] }
  const present = {
    providers: [{ providerId: "codex", effectiveReadiness: { status: "ready" },
      cli: { cliId: "codex", label: "Codex", state: "ready", detectedVersion: "1.0", executablePath: "C:/codex.exe" } }],
  }
  let shellState = { loaded: false, inventory: absent }
  let pickerState = { loaded: false, inventory: absent }
  let publishRefresh: (result: { inventory: typeof present }) => void = () => {}
  let releaseWarmup: (value: unknown) => void = () => {}
  const oldWarmup = new Promise((resolve) => { releaseWarmup = resolve })
  const listenerSource = await sourceExpression(CONTAINER, (node) =>
    ts.isCallExpression(node) && node.expression.getText() === "useEffect" &&
    node.getText().includes("codevalanche:runtime-inventory-changed"))
  const shellSource = await sourceExpression(SHELL, (node) =>
    ts.isCallExpression(node) && node.expression.getText() === "useEffect" &&
    node.getText().includes("startCodevalancheDesktopRuntimeInventoryWakeRefresh") &&
    node.getText().includes("warmCodevalancheDesktopRuntimeInventory"))
  assert.ok(listenerSource && shellSource)
  const stopListening = evaluate(listenerSource, {
    window: target, CustomEvent: InventoryEvent,
    runtimeInventoryEventGenerationRef: { current: 0 },
    setRuntimeInventory: (update: typeof pickerState | ((state: typeof pickerState) => typeof pickerState)) => {
      pickerState = typeof update === "function" ? update(pickerState) : update
    },
  })() as () => void
  const stopShell = evaluate(shellSource, {
    window: target, CustomEvent: InventoryEvent,
    setRuntimeInventory: (update: (state: typeof shellState) => typeof shellState) => { shellState = update(shellState) },
    scheduleCodevalancheDesktopRuntimeInventoryAfterFirstPaint: (callback: () => void) => { callback(); return () => {} },
    startCodevalancheDesktopRuntimeInventoryWakeRefresh: (input: { onInventory: typeof publishRefresh }) => {
      publishRefresh = input.onInventory
      return { noteRead: () => {}, refresh: () => new Promise(() => {}), stop: () => {} }
    },
    subscribeToCodevalancheWake: () => {},
    subscribeCodevalancheDesktopProviderRuntimeChanged: () => {},
    warmCodevalancheDesktopRuntimeInventory: () => oldWarmup,
    selectCodevalancheStudioStartHarness,
  })() as () => void
  publishRefresh({ inventory: present })
  assert.equal(selectCodevalancheStudioStartHarness(shellState as never).state, "detected")
  assert.equal(selectCodevalancheStudioStartHarness(pickerState as never).state, "detected")
  releaseWarmup({ inventory: absent })
  await oldWarmup
  assert.equal(selectCodevalancheStudioStartHarness(shellState as never).state, "detected")
  assert.equal(selectCodevalancheStudioStartHarness(pickerState as never).state, "detected")
  stopShell()
  stopListening()
})
