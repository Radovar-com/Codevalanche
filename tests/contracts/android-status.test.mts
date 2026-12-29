import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import * as preview from "../../lib/generated/contracts/workspace-routes/preview-replies.ts"
import * as contract from "../../lib/generated/contracts/workspace-routes/android-status.ts"
import { ANDROID_ERROR_CODES } from "../../lib/android/codevalancheAndroidContracts.ts"
import { inspectAndroidProducer } from "./android-producer-probe.mjs"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const http = { ok: true, status: 200 }
const base = { phase: "idle", mobileProject: false, agentUsing: false, agentSeq: 0 }
const image = { id: "system-images;android-36.1;google_apis;x86_64", api: 36.1, abi: "x86_64" }
const sdk = { sdkRoot: "fixture", images: [image] }
const answer = (changes = {}) => ({ ok: true, status: { ...base, ...changes } })
const partial = answer({ ...sdk, images: [image, { ...image, api: 35 }] })
const components = "app/studio/_components/"

test("Android GET validates native phases, counters and HTTP refusal pairs", () => {
  for (const fields of [{}, sdk, { phase: "starting", step: "device" },
    { phase: "installing", step: "verify", downloaded: 1, total: 3 },
    { phase: "running", device: "fixture", imageId: image.id }, { phase: "error", error: "boot" }]) {
    assert.deepEqual(contract.readAndroidStatus(http, answer(fields)), answer(fields))
  }
  for (const code of ANDROID_ERROR_CODES) {
    const status = ["permission", "consent", "licence"].includes(code) ? 403 : 409
    assert.deepEqual(contract.readAndroidStatus({ ok: false, status }, { ok: false, code }), { ok: false, code, knownImages: [] })
  }
  for (const fields of [{ phase: "running" }, { phase: "running", device: "fixture", imageId: "foreign" }, { phase: "idle", error: "busy" }, { agentUsing: 1 },
    { mobileProject: null }, { agentSeq: 0.1 }, { agentSeq: Number.MAX_SAFE_INTEGER + 1 },
    { phase: "installing", step: "other", downloaded: 0, total: 1 }, { phase: "error", error: "other" },
    { sdkRoot: "x" }, { images: [] }]) assert.equal(contract.readAndroidStatus(http, answer(fields)).ok, false)
  for (const bad of [image, null, { ...image, api: 36 }, { ...image, abi: "arm64-v8a" }]) {
    const invalid = answer({ ...sdk, images: [image, bad] })
    assert.deepEqual(contract.readAndroidStatus(http, invalid), { ok: false, code: "unavailable", knownImages: [image] })
  }
  for (const raw of [null, { ok: true }, { ...answer(), plan: {} }, { ok: true, status: { phase: "idle" } }]) {
    assert.equal(contract.readAndroidStatus(http, raw).ok, false)
  }
  for (const status of [201, 409, 503]) assert.equal(contract.readAndroidStatus({ ok: status < 300, status }, answer()).ok, false)
  assert.deepEqual(contract.readAndroidStatus({ ok: false, status: 409 }, { ok: false, code: "permission" }),
    { ok: false, code: "unavailable", knownImages: [] })
})

// Evaluate only local hook functions. All reads and clocks are synthetic.
// No stream, action, SDK or real transport is provided.
function hooks(file: string, responses: unknown[]) {
  const values: unknown[] = [], methods: string[] = []
  let index = 0, focus: (() => void) | undefined
  const mock = {
    useCallback: (value: unknown) => value,
    useMemo: (fn: () => unknown) => fn(),
    useState(initial: unknown) {
      const slot = index++
      if (slot >= values.length) values.push(initial)
      return [values[slot], (v: unknown) => { values[slot] = typeof v === "function" ? v(values[slot]) : v }]
    },
    useRef(initial: unknown) { return values[index++] ??= { current: initial } },
    useEffect(effect: () => void) { if (file === "useCodevalancheStudioAndroidPresence") effect() },
    buildCodevalancheAndroidDeviceUrl: () => "fixture",
    codevalancheRoutePath: () => "fixture",
    observeCodevalancheAndroidStatusStream: () => () => {},
    isCodevalancheAndroidPresent: (status: typeof base) => status.mobileProject === true,
    didCodevalancheAndroidAgentAct: (prior: number | null, next: number) => prior !== null && next > prior,
    studioRequest: async () => ({ ...http, body: await responses.shift() }),
    requestCodevalancheRoute: async (_url: string, input: { method: string }) => {
      methods.push(input.method)
      assert.equal(input.method, "GET")
      return await responses.shift()
    },
    ANDROID_ERROR_CODES,
  }
  const js = ts.transpileModule(read(components + file + ".ts"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  type Model = { request: () => Promise<unknown>; status: unknown; error: unknown; knownImages: unknown[]; plan: unknown }
  const module = {} as {
    useCodevalancheAndroidDevice: (workspace: string) => Model
    useCodevalancheStudioAndroidPresence: (props: object) => unknown
  }
  new Function("exports", "require", "window", "setTimeout", "clearTimeout", js)(module,
    (key: string) => key.endsWith("/android-status.ts") ? contract : key.endsWith("/preview-replies.ts") ? preview : mock,
    { addEventListener(_key: string, fn: () => void) { focus = fn } }, () => 1, () => {})
  return {
    render() { index = 0; return module.useCodevalancheAndroidDevice("sample") },
    presence(props: object) { module.useCodevalancheStudioAndroidPresence(props) },
    wake() { focus?.() }, values, methods,
  }
}
function response(data: unknown, status = 200) {
  return { ok: status === 200, status, json: async () => data }
}

test("Android pane keeps usable image rows read-only and never accepts a plan through GET", async () => {
  const ui = hooks("useCodevalancheAndroidDevice", [response(partial), response(answer(sdk)),
    response({ ...answer(), plan: { id: "foreign" } }), response(answer(), 503), response(answer())])
  assert.equal(await ui.render().request(), null)
  assert.equal(ui.render().error, "unavailable")
  assert.deepEqual(ui.render().knownImages, [image])
  assert.deepEqual(ui.render().status, { phase: "idle" })
  await ui.render().request()
  assert.equal(ui.render().error, null)
  for (let n = 0; n < 2; n++) {
    assert.equal(await ui.render().request(), null)
    assert.equal(ui.render().error, "unavailable")
    assert.equal(ui.render().plan, null)
    assert.deepEqual(ui.render().status, answer(sdk).status)
  }
  await ui.render().request()
  assert.equal(ui.render().error, null)
  assert.deepEqual(ui.methods, Array(5).fill("GET"))
  const panel = read(components + "CodevalancheStudioAndroidDevicePanel.tsx")
  assert.match(panel, /if \(model\.readError\) void model\.request\(\)/)
  assert.match(panel, /model\.readError && !preparing && !running && !model\.plan \? \(\s*<ul>\{model\.knownImages\.map/)
})

test("An older Android read cannot replace the last valid answer or erase the latest transport failure", async () => {
  for (const latest of [response(answer(sdk)), { ...http, json: async () => { throw Error("offline") } }]) {
    let finish!: (value: unknown) => void
    const old = new Promise(resolve => { finish = resolve })
    const ui = hooks("useCodevalancheAndroidDevice", [old, latest])
    const pending = ui.render().request()
    const result = await ui.render().request()
    finish(response(answer()))
    assert.equal(await pending, null)
    assert.deepEqual(ui.render().status, result ? answer(sdk).status : { phase: "idle" })
    assert.equal(ui.render().error, result ? null : "transport")
  }
})

test("Android presence ignores a malformed agent counter and keeps the previous visible state", async () => {
  const ui = hooks("useCodevalancheStudioAndroidPresence", [
    answer({ mobileProject: true }), answer({ agentSeq: "2" }), answer({ agentSeq: 1 }),
  ])
  let actions = 0
  const flush = () => new Promise(resolve => setImmediate(resolve))
  ui.presence({ workspaceId: "fixture", conversationId: "fixture", onAgentAction() { actions++ } })
  await flush()
  assert.equal(ui.values[0], true)
  ui.wake()
  await flush()
  assert.equal(actions, 0)
  assert.equal(ui.values[0], true)
  ui.wake()
  await flush()
  assert.equal(actions, 1)
  assert.equal(ui.values[0], false)
})

test("Android GET follows the actual Rust route, status, image vocabulary and error pairs", t => {
  const root = "desktop/native/rust/codevalanche-device-preview/src/android/"
  const shell = "desktop/src-tauri/src/native_route_android_device.rs"
  const native = ["contracts", "route", "sdk", "service", "install"].map(name => root + name + ".rs")
  const replies = "desktop/native/rust/codevalanche-device-preview/src/preview_replies.rs"
  const sources = new Map([...native, shell, replies].map(file => [file, read(file)]))
  const baseline = inspectAndroidProducer(read)
  let count = 0
  for (const [file, fragment, replacement] of [
    [shell, '"/android-device"', '"/changed"'], [shell, "route::get(&self.service", "route::post(&self.service"],
    [replies, 'StatusData => "status"', 'StatusData => "other"'],
    [replies, 'str => "code"', 'str => "other"'], [replies, "403", "401"],
    [native[1], "reply::status::<AndroidRead>", "reply::status::<AndroidEdit>"],
    [native[1], '"expectedWorkspaceId"', '"other"'], [native[1], '"conversationId"', '"other"'],
    [native[3], "agent_seq: u64,", "agent_seq: String,"], [native[3], 'out.set("mobileProject"', 'out.set("other"'],
    [native[3], 'out.set("images"', 'out.set("other"'], [native[3], 'out.remove("sdkRoot")', 'out.remove("key")'],
    [native[3], 'out.set("agentSeq"', 'out.set("other"'], [native[3], 'out.set("agentUsing"', 'out.set("other"'],
    [native[0], 'with("phase", "idle")', 'with("phase", "other")'], [native[0], 'with("step", "device")', 'with("step", "other")'],
    [native[0], 'with("imageId", image_id)', 'with("other", image_id)'], [native[0], 'with("error", code)', 'with("error", "other")'],
    [native[0], "downloaded: u64, total: u64", "downloaded: u64, total: u8"],
    [native[0], "pub api: f64,", "pub api: String,"], [native[0], 'with("abi", self.abi.as_str())', 'with("abi", "other")'],
    [native[0], '"busy",', '"other",'], [native[2], '"google_apis_playstore"', '"alternate"'],
    [native[2], '^android-[0-9]+', '^android-[0-9]*'],
    [native[4], 'progress("verify",', 'progress("other",'],
  ]) {
    const changed = sources.get(file)!.replaceAll(fragment, replacement)
    assert.notEqual(changed, sources.get(file), fragment)
    let result: string | null = null
    try { result = inspectAndroidProducer((path: string) => path === file ? changed : sources.get(path)!) }
    catch (error) { assert.match(String(error), /Android status:/) }
    assert.notEqual(result, baseline, fragment)
    count++
  }
  t.diagnostic(count + " producer mutations rejected or propagated")
})
