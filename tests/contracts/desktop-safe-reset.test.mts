import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import * as contract from "../../lib/generated/contracts/desktop-host/index.ts"
import { desktopSafeResetContract } from "../../scripts/contracts/desktop-host-safe-reset.mjs"

const id = "a".repeat(64), other = "b".repeat(64)
const target = { path: "fixture/cache", kind: "directory", category: "cache", fingerprint: "native-id" } as const
const preserved = [{ path: "fixture/storage", reason: "window_storage_preserved" }]
const refused = [{ path: "fixture/project", reason: "project_not_selected", category: "selected_project" }] as const
const removed = [{ path: target.path, category: target.category, reason: "removed" }]
const plan = { schemaVersion: 1, planId: id, targets: [target], preserved, refused } as const
const report = { schemaVersion: 1, planId: id, completed: true, removed, preserved, refused }
const preview = (changes = {}) => ({ ok: true, plan: { ...plan, ...changes } })
const apply = (changes = {}) => ({ ok: true, report: { ...report, ...changes } })
const failure = { ok: false, error: "plan_confirmation_mismatch" }

test("A reset preview accepts the native count and older hosts but no malformed target or hidden member", () => {
  for (const extra of [{}, { workspaceId: "w", fileCount: { files: 0, moreThanCap: false } },
    { fileCount: { files: 100000, moreThanCap: true } }]) {
    const answer = preview({ targets: [{ ...target, ...extra }] })
    assert.deepEqual(contract.readDesktopResetPreview(answer), answer)
  }
  for (const bad of [{ category: "selected_project" }, { category: "foreign" }, { atNextStart: true },
    { kind: "link" }, { path: "\0" }, { fingerprint: "" }, { workspaceId: null }, { fileCount: undefined },
    { kind: "file", fileCount: { files: 0, moreThanCap: false } },
    ...[-1, 0.1, 100001, "3"].map(files => ({ fileCount: { files, moreThanCap: false } })),
    { fileCount: { files: 2, moreThanCap: true } }, { fileCount: { files: 3, moreThanCap: 1 } }]) {
    assert.equal(contract.readDesktopResetPreview(preview({ targets: [target, { ...target, ...bad }] })), null)
  }
  let reads = 0
  const accessor = Object.defineProperty({ ...target }, "path", { enumerable: true, get() { reads++; return "x" } })
  for (const bad of [{ targets: [accessor] }, { targets: new Array(1) }, { preserved: [null] },
    { refused: [{ reason: "missing-path" }] }, { protection: {} }, { schemaVersion: 2 },
    { planId: id.toUpperCase() }, { planId: id + "\n" }]) assert.equal(contract.readDesktopResetPreview(preview(bad)), null)
  assert.equal(reads, 0)
  const raw = { ...target, path: "before" }
  const answer = contract.readDesktopResetPreview(preview({ targets: [raw] }))
  raw.path = "after"
  assert.equal(answer?.ok && answer.plan.targets[0].path, "before")
})

test("Only a report for the reviewed plan may complete and native partial or deferred results stay distinct", () => {
  const held = { path: "fixture/held", reason: "delete_failed:32", category: "cache" }
  for (const answer of [apply(), apply({ completed: false, removed: [], refused: [...refused, held] }),
    apply({ completed: false, refused: [...refused, held] }),
    apply({ removed: [{ ...removed[0], reason: "removed_at_next_start" }] }), failure]) {
    assert.deepEqual(contract.readDesktopResetApply(answer, plan), answer)
  }
  for (const bad of [{ planId: other }, { schemaVersion: "1" }, { completed: 1 }, { extra: 1 }, { refused: [] },
    { refused: [...refused, held] }, { preserved: [] }, { preserved: [{ reason: 0 }] },
    { removed: [held] }, { removed: [{ ...removed[0], category: "selected_project" }] }, { removed: [null] }]) {
    assert.equal(contract.readDesktopResetApply(apply(bad), plan), null)
  }
  for (const bad of [null, preview(), { ok: false, error: 1 }, { ...failure, report }, { ...apply(), error: failure.error }]) {
    assert.equal(contract.readDesktopResetApply(bad, plan), null)
  }
})

test("Reset reports retain all bound refusals and account for each counted directory once", () => {
  assert.equal(contract.readDesktopResetPreview(preview({ targets: [target, { ...target }] })), null)
  const snapshot = { ...plan, targets: [{ ...target, fileCount: { files: 1, moreThanCap: false } }] }
  const first = { path: "fixture/one", category: "cache", reason: "held" }
  const second = { ...first, path: "fixture/two" }
  const deferred = { ...removed[0], reason: "removed_at_next_start" }
  const partial = { completed: false, removed: [] }
  for (const change of [{ removed: [] }, { removed: [removed[0], removed[0]] },
    { removed: [{ ...removed[0], category: "settings" }] }, { removed: [{ ...removed[0], path: "fixture/other" }] },
    { ...partial, refused: [] }, { ...partial, refused: [...refused, first, first] }, { ...partial, refused: [first] }, { ...partial, refused: [...refused, first, second] },
    { ...partial, refused: [...refused, first], removed: [deferred] }]) {
    assert.equal(contract.readDesktopResetApply(apply(change), snapshot), null)
  }
  for (const change of [{ removed: [deferred] }, { ...partial, refused: [first, ...refused] },
    { ...partial, refused: [...refused, first] }, { removed: [...removed, { ...removed[0], path: "fixture/new" }] }]) {
    assert.deepEqual(contract.readDesktopResetApply(apply(change), snapshot), apply(change))
  }
  // Old previews without a count cannot prove which directories were immediate.
  assert.deepEqual(contract.readDesktopResetApply(apply({ removed: [] }), plan), apply({ removed: [] }))
})

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replace(/\r\n/g, "\n")

// Run only the event-handler closures with local state and a synthetic bridge.
// No JSX is rendered. The module cannot import the shell or invoke Tauri.
function screen(answers: unknown[], receipt: unknown) {
  const source = read("app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx")
    .replace("  const refusal = error ?", "  return { preview, apply }\n  const refusal = error ?")
  const js = ts.transpileModule(source, { fileName: "reset.tsx", compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText
  let slot = 0
  const state: unknown[] = [], calls: unknown[] = []
  let cleanup: (() => void) | undefined
  const stub = {
    useState(initial: unknown) {
      const i = slot++
      if (i >= state.length) state.push(initial)
      return [state[i], (value: unknown) => { state[i] = value }]
    },
    useRef(initial: unknown) {
      const i = slot++
      return state[i] ??= { current: initial }
    },
    useEffect(effect: () => void | (() => void)) {
      if (!cleanup) cleanup = effect() || (() => {})
    },
    createCodevalancheSettingsMessage: (key: string) => key,
  }
  const safeReset = {
    async preview(paths: string[]) { calls.push(["preview", paths]); return answers.shift() },
    async apply(paths: string[], confirmed: string) { calls.push(["apply", paths, confirmed]); return receipt },
  }
  const component = {} as { CodevalancheDesktopSafeResetSection: (input: object) => { preview(): Promise<boolean>; apply(): Promise<void> } }
  new Function("exports", "require", "globalThis", js)(component,
    (key: string) => key.endsWith("/desktop-host/index.ts") ? contract : stub, { codevalancheDesktop: { safeReset } })
  const render = () => { slot = 0; return component.CodevalancheDesktopSafeResetSection({}) }
  return { render, state, calls, confirm: () => { state[2] = id }, leave: () => cleanup?.() }
}

test("Settings cannot confirm a plan that contains a single malformed row", async () => {
  const ui = screen([preview({ targets: [target, { ...target, fingerprint: null }] })], apply())
  assert.equal(await ui.render().preview(), false)
  assert.equal(ui.state[0], null)
  assert.ok(ui.state[5])
})

test("Settings never displays a wrong-plan success or resends its confirmation", async () => {
  for (const answer of [apply({ planId: other }), apply({ removed: [null] }), { ...failure, report }]) {
    const ui = screen([preview()], answer)
    assert.equal(await ui.render().preview(), true)
    await ui.render().apply()
    ui.confirm()
    const handlers = ui.render()
    await Promise.all([handlers.apply(), handlers.apply()])
    assert.equal(ui.state[3], null)
    assert.equal(ui.state[2], null)
    assert.equal(ui.state[0], null)
    assert.equal(ui.state[5], "settings.restore.codevalancheCouldNotApplyTheReviewedResetPlan")
    assert.deepEqual(ui.calls, [["preview", []], ["apply", [], id]])
  }
})

test("Settings requires fresh confirmation after native mismatch, reports every started deletion and ignores late previews", async () => {
  const ui = screen([preview(), preview({ planId: other })], failure)
  await ui.render().preview()
  ui.confirm()
  await ui.render().apply()
  assert.deepEqual(ui.state[0], preview({ planId: other }).plan)
  assert.equal(ui.state[2], null)
  assert.equal(ui.state[5], "settings.restore.planChanged")
  await ui.render().apply()
  assert.deepEqual(ui.calls, [["preview", []], ["apply", [], id], ["preview", []]])
  for (const late of [false, true]) {
    const next = screen([preview()], apply())
    await next.render().preview()
    next.confirm()
    const task = next.render().apply()
    if (late) next.leave()
    await task
    // The data is gone either way: opening another project may not hide what was deleted.
    assert.deepEqual(next.state[3], report)
    assert.equal(next.state[2], null)
  }
  const left = screen([preview()], apply())
  const reading = left.render().preview()
  left.leave()
  await reading
  assert.equal(left.state[0], null)
})

test("Safe reset rejects detached routes and every renamed or retyped Serde field", t => {
  const bridge = "desktop/src-tauri/src/desktop-host-bridge.js"
  const native = "desktop/native/rust/codevalanche-safe-reset/src/lib.rs"
  const commands = "desktop/src-tauri/src/commands/"
  const cache = new Map<string, string>()
  const get = (path: string) => {
    if (!cache.has(path)) cache.set(path, read(path))
    return cache.get(path)!
  }
  const run = (file = "", replacement = "") => {
    const input = (path: string) => path === file ? replacement : get(path)
    return desktopSafeResetContract(input, input(bridge))
  }
  const baseline = run()
  let mutations = 0
  function reject(file: string, from: string, to: string) {
    const changed = get(file).replace(from, to)
    assert.notEqual(changed, get(file))
    assert.throws(() => run(file, changed), /safe reset/i)
    mutations++
  }
  for (const name of ["ResetTarget", "ResetPathReport", "TargetFileCount", "ResetPlan", "ResetReport"]) {
    const block = new RegExp("pub struct " + name + " \\{[^}]+\\}").exec(get(native))![0]
    for (const [field, key] of block.matchAll(/pub (\w+): [\w<>]+,/g)) {
      reject(native, block, block.replace(field, field.replace(key, key + "_changed")))
      reject(native, block, block.replace(field, "pub " + key + ": i16,"))
    }
  }
  assert.equal(mutations, 44)
  for (const method of ["apply", "preview"]) {
    reject(bridge, "call('safe_reset_" + method + "'", "call('other'")
    reject("desktop/src-tauri/src/host_bridge.rs", "safe_reset_" + method + " =>", "other =>")
  }
  reject(commands + "security_state.rs", "!= Some(confirmed)", "== Some(confirmed)")
  reject(commands + "security_state.rs", '["selectedProjectPaths", "confirmedPlanId"]', '["selectedProjectPaths"]')
  reject(commands + "authorities/security_state.rs", "self.config.safe_reset.invoke", "other")
  // The host's own envelope: a word changed on that side alone left the window without any answer.
  const envelope = native.replace("lib.rs", "answer.rs")
  for (const field of ["plan: Plan", "report: Report", "code: Code"]) reject(envelope, "pub " + field, "pub reset_" + field)
  reject(commands + "authorities/safe_reset.rs", "AppliedEnvelope<Value>", "PreviewEnvelope<Value>")
  const told = run(envelope, get(envelope).replace('"project_not_selected"', '"project_left_out"'))
  assert.notDeepEqual(told.lines, baseline.lines)
  reject(commands + "authorities/safe_reset.rs", '"safeReset.apply" => "apply"', '"safeReset.apply" => "preview"')
  reject(commands + "authorities/safe_reset.rs", 'envelope.insert("confirmedPlanId"', 'envelope.insert("wrong"')
  reject(commands + "authorities/safe_reset.rs", 'MAX_PATH_LIST: usize = 500', 'MAX_PATH_LIST: usize = 501')
  reject(commands + "security_state.rs", 'let Some(text) = entry.as_str()', 'let Some(text) = entry.as_u64()')
  reject(native, '    ProjectMetadata,', '    ProjectMetadataChanged,')
  reject(native, 'skip_serializing_if = "Option::is_none"', "default")
  reject(native, "confirmed_plan_id != plan.plan_id", "confirmed_plan_id == plan.plan_id")
  reject(native, "schema_version: 1,", "schema_version: 2,")
  reject(native.replace("lib.rs", "confirmed_removal.rs"), "report.completed = false", "report.completed = true")
  const changed = run(native, get(native).replace("100_000;", "123_456;"))
  assert.notDeepEqual(changed.lines, baseline.lines)
  assert.match(changed.lines.join("\n"), /count\.files > 123456/)
  t.diagnostic(mutations + " mutations rejected and a native count limit propagated")
})
