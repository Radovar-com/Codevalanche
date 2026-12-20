import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"

const file = "app/studio/_components/useCodevalancheStudioSidebarOrganizerEntries.ts"
const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
const sync = tree.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === "useCodevalancheStudioSidebarOrganizerSync")
assert.ok(sync)
const compiled = ts.transpileModule(sync.getText(tree), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText

function fixture() {
  const values: unknown[] = []
  const hooks: { deps: unknown[]; cleanup?: () => void }[] = []
  const timers = new Map<number, () => void>()
  let timerId = 0
  let releaseCount = 0
  let cursor = 0
  const exports = {}
  const mount = new Function("exports", "useState", "useMemo", "useEffect", "window",
    "useCodevalancheStudioSidebarViewState", "forgetCodevalancheStudioSidebarConversations",
    compiled + "\nreturn useCodevalancheStudioSidebarOrganizerSync")
  function replace(index: number, deps: unknown[]) {
    const current = hooks[index]
    if (current && deps.every((value, i) => Object.is(value, current.deps[i]))) return null
    current?.cleanup?.()
    return hooks[index] = { deps }
  }
  const render = mount(exports,
    (initial: unknown) => {
      const index = cursor++
      if (!(index in values)) values[index] = initial
      return [values[index], (next: unknown) => { values[index] = next }]
    },
    (compute: () => unknown, deps: unknown[]) => {
      const index = cursor++
      if (replace(index, deps)) values[index] = compute()
      return values[index]
    },
    (effect: () => (() => void) | undefined, deps: unknown[]) => {
      const hook = replace(cursor++, deps)
      if (hook) hook.cleanup = effect()
    },
    {
      setTimeout(run: () => void, delay: number) {
        assert.equal(delay, 0)
        timers.set(++timerId, run)
        return timerId
      },
      clearTimeout(id: number) { timers.delete(id) },
    },
    () => {}, () => {},
  )
  const input = {
    allWorkspaceIds: ["a"],
    organizerConversationsStatus: "idle",
    organizerConversationsStatusRef: { current: "idle" },
    organizerPreferencesSettled: false,
    firstSurfaceRevealed: false,
    releaseBootGate: () => { releaseCount++ },
    hasPendingWorkspaceConversations: () => false,
    composerDraftStorageSubject: { tenantId: "tenant", userId: "user" },
    organizerRefreshNonce: 0,
  }

  return {
    input, timers,
    render() { cursor = 0; return render(input).organizerIdleSettled },
    runTurn() {
      const queued = [...timers.values()]
      timers.clear()
      for (const run of queued) run()
    },
    cleanup() {
      for (const hook of hooks) hook?.cleanup?.()
      hooks.length = 0
    },
    releases: () => releaseCount,
  }
}

test("no-read confirmation belongs to the current Sidebar agenda and only follows its own loader turn", () => {
  const view = fixture()
  assert.equal(view.render(), false)
  assert.equal(view.timers.size, 0)
  view.input.organizerPreferencesSettled = true
  assert.equal(view.render(), false)
  view.runTurn()
  assert.equal(view.render(), true)
  assert.equal(view.releases(), 0)

  view.input.allWorkspaceIds = ["b"]
  assert.equal(view.render(), false, "project B has not had a turn")
  view.input.allWorkspaceIds = ["a"]
  assert.equal(view.render(), false, "returning to A needs a fresh agenda observation")
  view.input.composerDraftStorageSubject = { tenantId: "tenant", userId: "other" }
  assert.equal(view.render(), false)
  assert.equal(view.timers.size, 1)
  view.runTurn()
  assert.equal(view.render(), true)
})

test("Sidebar waits for active reads and preserves effect cleanup and Ready/Error releases", () => {
  const view = fixture()
  let pending = true
  view.input.hasPendingWorkspaceConversations = () => pending
  view.input.firstSurfaceRevealed = true
  assert.equal(view.render(), false)
  assert.equal(view.timers.size, 1)
  view.cleanup()
  assert.equal(view.timers.size, 0)
  assert.equal(view.render(), false)
  assert.equal(view.timers.size, 1)
  view.runTurn()
  assert.equal(view.render(), false, "an in-flight read is never an empty agenda")
  assert.equal(view.releases(), 0)

  pending = false
  for (const status of ["ready", "error"]) {
    view.input.organizerConversationsStatus = status
    view.input.organizerConversationsStatusRef.current = status
    assert.equal(view.render(), false)
  }
  assert.equal(view.releases(), 2)
})
