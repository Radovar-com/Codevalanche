import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import ts from "typescript"
import { advanceCodevalancheOnboarding } from "../../lib/desktop/onboarding/codevalancheOnboardingMachine.ts"
import { createCodevalancheOnboardingProgress } from "../../lib/desktop/onboarding/codevalancheOnboardingProgress.ts"

// Execute the shipping callbacks with controlled I/O. The navigation machine
// stays real; only settings persistence and the host's close boundary are held.
async function callback(file: string, name: string, bindings: Record<string, unknown>) {
  const source = await readFile(file, "utf8")
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let declaration = ""
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name && node.initializer)
      declaration = `const ${name} = ${node.initializer.getText(tree)}`
    if (ts.isFunctionDeclaration(node) && node.name?.text === name)
      declaration = node.getText(tree).replace(/^export\s+/, "")
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(declaration, `shipping callback ${name}`)
  const js = ts.transpileModule(declaration, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function(...Object.keys(bindings), `${js}; return ${name}`)(...Object.values(bindings))
}

const OVERLAY = "app/studio/_components/onboarding/CodevalancheOnboardingOverlay.tsx"
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

async function navigationFixture() {
  const progress = { ...createCodevalancheOnboardingProgress(), currentStepId: "models" as const, status: "in_progress" as const }
  const writes: Array<{ next: typeof progress; resolve: (ok: boolean) => void }> = []
  const closed: string[] = []
  const shown: unknown[] = []
  const leavingRef = { current: false }
  const move = await callback(OVERLAY, "move", {
    progress, advanceCodevalancheOnboarding, leavingRef, retryExitRef: { current: () => {} }, mounted: { current: true },
    useCallback: (fn: unknown) => fn,
    acknowledgePrivacyRef: { current: async () => {} },
    setActionMessage: () => {}, setProgress: (value: unknown) => shown.push(value),
    setIsLeaving: () => {}, setExitFailed: () => {}, cancelFirstTask: () => {}, studioT: (key: string) => key,
    persist: (next: typeof progress) => new Promise<boolean>((resolve) => writes.push({ next, resolve })),
    input: { onClose: (reason: string) => closed.push(reason) },
  })
  return { move, writes, closed, shown, progress }
}

test("failed exit keeps the walk and its current step available for recovery", async () => {
  const f = await navigationFixture()
  f.move("resume_later")
  f.writes[0]!.resolve(false)
  await flush()
  assert.deepEqual(f.closed, [], "a failed save must not hide the error by closing")
  assert.deepEqual(f.shown.at(-1), f.progress)
  f.move("resume_later")
  f.writes[1]!.resolve(true)
  await flush()
  assert.deepEqual(f.closed, ["resume_later"])
})

test("pending exit cannot be overwritten by Next, Back, a jump or another close", async () => {
  const f = await navigationFixture()
  f.move("resume_later")
  f.move("continue")
  f.move("back")
  f.move("continue", "task")
  f.move("resume_later")
  assert.equal(f.writes.length, 1)
  f.writes[0]!.resolve(true)
  await flush()
  assert.deepEqual(f.closed, ["resume_later"])
})

test("Settings entry closes Settings before requesting the walk and carries its return destination", async () => {
  const events = new EventTarget()
  const observed: Array<[string, unknown]> = []
  for (const name of ["codevalanche-studio-close-settings", "codevalanche-studio-open-setup-guide"])
    events.addEventListener(name, (event) => observed.push([event.type, (event as CustomEvent).detail]))
  const open = await callback("app/studio/_components/onboarding/CodevalancheOnboardingGate.tsx", "requestCodevalancheOnboardingWalk", {
    window: events, CustomEvent, CODEVALANCHE_ONBOARDING_OPEN_EVENT: "codevalanche-studio-open-setup-guide",
  })
  open({ returnToSettings: true })
  assert.deepEqual(observed, [
    ["codevalanche-studio-close-settings", null],
    ["codevalanche-studio-open-setup-guide", { returnToSettings: true }],
  ])
})

test("a Settings destination leaves the walk before opening the destination", async () => {
  const order: string[] = []
  const runTarget = await callback(OVERLAY, "runTarget", {
    useCallback: (fn: unknown) => fn, setActionMessage: () => {}, setSignInLink: () => {}, setBusyTargetKind: () => {},
    mounted: { current: true }, refresh: () => {}, chooseFolder: () => {},
    input: { onClose: () => order.push("closed"), onOpenDiagnostics: () => order.push("diagnostics") },
    openCodevalancheOnboardingSettingsTarget: () => order.push("settings"),
    leaveForSettings: async (open: () => void) => { order.push("closed"); open() },
  })
  await runTarget({ kind: "settings_section", settingsSection: "providers" })
  assert.deepEqual(order, ["closed", "settings"])
})

test("the local-model Settings action opens Local AI even when a provider target is also present", async () => {
  const destinations: string[] = []
  const run = await callback(OVERLAY, "runModelPathAction", {
    useCallback: (fn: unknown) => fn, setActionMessage: () => {}, setSignInLink: () => {}, setBusyTargetKind: () => {},
    mounted: { current: true }, refresh: () => {}, readSecrets: async () => {}, modelPathStatuses: [],
    targets: [
      { kind: "settings_section", settingsSection: "providers" },
      { kind: "settings_section", settingsSection: "localAi" },
    ],
    openCodevalancheOnboardingSettingsTarget: (target: { settingsSection: string }) => destinations.push(target.settingsSection),
    leaveForSettings: async (open: () => void) => open(),
  })
  await run("local", "open_settings")
  await run("codex", "open_settings")
  assert.deepEqual(destinations, ["localAi", "providers"])
})
