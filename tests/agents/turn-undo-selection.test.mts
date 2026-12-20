import assert from "node:assert/strict"
import test from "node:test"
import { createHookHost, deferred, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

const folder = "app/studio/_components/"
const components = new Proxy({}, { get: (_, name) => name })
const ui = {
  "@/components/ui/alert-dialog": components,
  "@/components/ui/button": components,
  "@/components/ui/checkbox": components,
  "@/components/ui/confirm-dialog": components,
  "@/components/ui/icons": components,
  "@/components/ui/input": components,
  "@/lib/ui/conversation-styles": {},
  "@/lib/localization/codevalancheStudioLocalization.ts": {
    useCodevalancheStudioLocalization: () => ({ t: (key: string) => key, translator: { formattingLocale: "en" } }),
  },
}

function nodes(tree: any, type: any): any[] {
  if (Array.isArray(tree)) return tree.flatMap(item => nodes(item, type))
  if (!tree?.props) return []
  return [...(tree.type === type ? [tree.props] : []), ...nodes(tree.props.children, type)]
}

function choices(revision: string) {
  const changes = Array.from({ length: 10 }, (_, n) => ({ path: revision + "-" + n, kind: "modified" }))
  return { revision, changes, selectable: changes.map((_, n) => n) }
}

// Render the actual picker and give each keyed contents instance its own hook lifetime.
function picker(onConfirm: (selection: unknown) => void = () => {}) {
  const reads: { signal: AbortSignal; result: ReturnType<typeof deferred> }[] = []
  const parent = createHookHost()
  let child = createHookHost()
  let key: string | null | undefined
  let host = parent
  const react = new Proxy({}, { get: (_, name) => Reflect.get(host.react, name) })
  const { CodevalancheStudioTurnUndoSelection: Picker } = loadWholeModule(folder + "CodevalancheStudioTurnUndoSelection.tsx", {
    ...ui, react, "./agentTurnJournalClient.ts": {
      readUndoChoices: (_workspace: string, _run: string, signal: AbortSignal) => {
        const result = deferred()
        reads.push({ signal, result })
        return result.promise
      },
    },
  })
  function render(workspaceId = "w", runId = "r") {
    host = parent
    const dialog = parent.render(() => Picker({ workspaceId, runId, onConfirm }))
    const contents = dialog.props.children[1]
    if (key !== contents?.key) {
      child.dispose()
      child = createHookHost()
      key = contents?.key
    }
    host = child
    const tree = contents && child.render(() => contents.type(contents.props))
    return {
      open: dialog.props.onOpenChange, boxes: nodes(tree, "Checkbox"), search: nodes(tree, "Input")[0],
      confirm: nodes(tree, "AlertDialogAction")[0]?.onClick, retry: nodes(tree, "Button")[0]?.onClick,
    }
  }
  return { render, reads, dispose() { child.dispose(); parent.dispose() } }
}

test("rapid toggles and filtering keep the checked indices from exactly one revision", async t => {
  const sent: unknown[] = []
  const p = picker(value => sent.push(value))
  t.after(p.dispose)
  p.render().open(true)
  p.render()
  p.reads[0]!.result.resolve(choices("first"))
  await Promise.resolve()
  const view = p.render()
  view.boxes[7].onChange()
  view.boxes[2].onChange()
  view.boxes[4].onChange()
  view.boxes[4].onChange()
  view.search.onChange({ target: { value: "first-2" } })
  const filtered = p.render()
  assert.equal(filtered.boxes.length, 1)
  assert.equal(filtered.boxes[0].checked, true)
  filtered.confirm()
  filtered.confirm()
  assert.deepEqual(sent, [{ revision: "first", indices: [2, 7] }])
})

test("closing and reopening in the same update discards paths and late replies", async t => {
  const p = picker()
  t.after(p.dispose)
  const open = p.render().open
  open(true)
  p.render()
  open(false)
  open(true)
  p.render()
  assert.equal(p.reads[0]!.signal.aborted, true)
  p.reads[1]!.result.reject(new Error("synthetic read failure"))
  await new Promise(resolve => setImmediate(resolve))
  const retry = p.render().retry
  retry()
  p.render()
  p.reads[2]!.result.resolve(choices("new"))
  await Promise.resolve()
  p.reads[0]!.result.resolve(choices("old"))
  await Promise.resolve()
  const view = p.render()
  view.search.onChange({ target: { value: "new-1" } })
  assert.equal(p.render().boxes.length, 1)
  view.open(false)
  retry()
  assert.equal(p.render().search, undefined)
  assert.equal(p.reads.length, 3)
})

test("switching turn or project hides the old selection before another read", async t => {
  for (const [workspace, run] of [["w", "next"], ["other", "r"]] as const) {
    const sent: unknown[] = []
    const p = picker(value => sent.push(value))
    t.after(p.dispose)
    p.render().open(true)
    p.render()
    p.reads[0]!.result.resolve(choices("first"))
    await Promise.resolve()
    p.render().boxes[0].onChange()
    const stale = p.render().confirm
    assert.ok(stale)
    const next = p.render(workspace, run)
    assert.equal(next.confirm, undefined)
    assert.equal(next.boxes.length, 0)
    assert.equal(p.reads[0]!.signal.aborted, true)
    stale()
    assert.deepEqual(sent, [])
    assert.equal(p.render().confirm, undefined)
    assert.equal(p.reads.length, 1)
  }
})

test("whole-turn and selective Undo in the same tick share the journal row's pending guard", async t => {
  const rows = [createHookHost(), createHookHost()]
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "document")
  Object.defineProperty(globalThis, "document", { configurable: true, value: new EventTarget() })
  t.after(() => {
    for (const row of rows) row.dispose()
    if (descriptor) Object.defineProperty(globalThis, "document", descriptor)
    else Reflect.deleteProperty(globalThis, "document")
  })
  const summary = { status: "complete", total: 2, counts: { modified: 2 }, canSelect: true }
  for (const [index, row] of rows.entries()) {
    const selectiveFirst = index === 0
    const writes: unknown[] = []
    const pending = deferred()
    const { CodevalancheStudioAgentTurnJournalRow: Row } = loadWholeModule(folder + "CodevalancheStudioAgentTurnJournalRow.tsx", {
      ...ui, react: row.react, "./CodevalancheStudioTurnUndoSelection": components,
      "./codevalancheStudioWorkspaceFilesEvent.ts": {},
      "./agentTurnJournalClient.ts": {
        readAgentTurnJournal: async () => summary, summarizeTurn: () => summary,
        changeAgentTurnJournal: (workspace: string, run: string, action: unknown) => {
          writes.push([workspace, run, action])
          return pending.promise
        },
      },
    })
    const render = () => row.render(() => Row({ workspaceId: "w", runId: "r" }))
    render()
    await Promise.resolve()
    const tree = render()
    const all = nodes(tree, "Button").find(button => button["data-testid"] === "codevalanche-changed-files-undo").onClick
    const selection = { revision: "first", indices: [1] }
    const selected = () => nodes(tree, "CodevalancheStudioTurnUndoSelection")[0].onConfirm(selection)
    for (const action of selectiveFirst ? [selected, all] : [all, selected]) action()
    assert.deepEqual(writes, [["w", "r", selectiveFirst ? selection : "undo"]])
    pending.resolve({ ok: false, conflicts: [] })
    await Promise.resolve()
  }
})
