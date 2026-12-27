import { shellRepliesFile } from "../../scripts/contracts/desktop-host-shell-replies.mjs"
import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { subscribeCodevalancheDesktopPowerEvents } from "../../lib/desktop/codevalancheDesktopPowerClient.ts"
import { resolveCodevalancheDesktopPtyBridge } from "../../lib/desktop/codevalancheDesktopPtyClient.ts"
import { type DesktopPtyEvent, desktopPowerEvent, type DesktopPowerEvent, desktopRendererActions, HOST_LOAD_EVENT, subscribeDesktopLoad, type HostLoadSnapshot } from "../../lib/generated/contracts/desktop-host/index.ts"
import { subscribeCodevalancheStudioDesktopMenuActions } from "../../app/studio/_components/codevalancheStudioDesktopMenuSubscription.ts"
import { watchCodevalancheHostLoad } from "../../lib/desktop/codevalancheHostLoad.ts"
import { tauriRegistry } from "../../scripts/contracts/operation-inventory-tauri.mjs"
import { desktopSubscriptionLines, projectSubscriptions } from "../../scripts/contracts/desktop-host-subscriptions.mjs"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const root = "desktop/src-tauri/src/"
const js = root + "desktop-host-bridge.js"
const menu = root + "menu/mod.rs"
const types = "lib/generated/contracts/desktop-host/index.ts"
const client = "app/studio/_components/codevalancheStudioDesktopMenuSubscription.ts"
const sample = "desktop/native/rust/codevalanche-host-load/src/snapshot.rs"

// Only the two subscription primitives exist here. No shell command can run.
function bridge() {
  const handlers = new Map<string, (frame: { payload: unknown }) => void>()
  const detached: string[] = []
  type Callback = (frame: { payload: unknown }) => void
  const window = { __TAURI_INTERNALS__: {
    transformCallback: (callback: Callback) => callback,
    invoke: async (method: string, args: { event: string; handler: Callback }) => {
      if (method === "plugin:event|unlisten") detached.push(args.event)
      else {
        assert.equal(method, "plugin:event|listen")
        assert.equal(handlers.has(args.event), false)
        handlers.set(args.event, args.handler)
      }
      return 1
    },
  } }
  const actionChannel = /pub const MENU_ACTION_EVENT: &str = "([^"]+)"/.exec(read(menu))![1]
  runInNewContext(read(js).replace("__MENU_ACTION_EVENT__", actionChannel), { window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 32, __MOBILE_BRIDGE_AVAILABLE__: false })
  const api = Reflect.get(window, "codevalancheDesktop")
  const emit = (channel: string, payload: unknown) => handlers.get(channel)!({ payload })
  return { api, emit, actionChannel, detached }
}

test("Tauri menu delivers native renderer actions to the current handler and rejects late or foreign frames", async () => {
  const { api, actionChannel, emit, detached } = bridge()
  const seen: string[] = []
  const handlerRef = { current: (action: string) => { seen.push(action) } }
  const off = subscribeCodevalancheStudioDesktopMenuActions({ bridge: api, handlerRef })
  assert.ok(off)
  for (const action of desktopRendererActions) emit(actionChannel, action)
  assert.deepEqual([...seen], [...desktopRendererActions])
  handlerRef.current = action => { seen.push("current:" + action) }
  for (const invalid of ["restart-sidecar", "menu-new-chat", "find ", "unknown", { action: "find" }, null]) emit(actionChannel, invalid)
  emit(actionChannel, "find")
  off()
  emit(actionChannel, "new-chat")
  assert.deepEqual(seen, [...desktopRendererActions, "current:find"])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(detached, [actionChannel])
  assert.equal(subscribeCodevalancheStudioDesktopMenuActions({ bridge: undefined, handlerRef }), undefined)
})

test("Tauri load uses the native snapshot guard and never revives a cancelled subscription", async () => {
  const { api, emit, detached } = bridge()
  const signal = { level: "none", since: null } as const
  const data = {
    v: 1, sampledAt: 12345, hostName: "lab", drives: [], heaviest: [], cpu: { usedPercent: 1 },
    memory: { availableBytes: 120, totalBytes: 200, commitPercent: 12 },
    pressure: { overall: "none", memory: signal, cpu: signal, disk: signal, io: signal },
  } satisfies HostLoadSnapshot
  const observed: HostLoadSnapshot[] = []
  const off = watchCodevalancheHostLoad({
    onSnapshot: api.hostLoad.onSnapshot,
    watch: async () => ({ ok: true, watcherId: "lab", snapshot: { ...data, sampledAt: 1 } }),
    unwatch: async () => ({ ok: true }), snapshot: async () => null,
  }, value => observed.push(value), { schedule: () => () => {} })
  for (const extra of [{ v: 2 }, { cpu: {} }, { heaviest: [null] }, { pressure: false }, { hostName: 1 }]) emit(HOST_LOAD_EVENT, { ...data, ...extra })
  emit(HOST_LOAD_EVENT, "new-chat")
  emit(HOST_LOAD_EVENT, data)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(observed, [data])
  off()
  emit(HOST_LOAD_EVENT, data)
  assert.deepEqual(observed, [data])
  assert.deepEqual(detached, [HOST_LOAD_EVENT])
  let send!: (value: unknown) => void
  let stops = 0
  const unsubscribe = subscribeDesktopLoad({ onSnapshot: fn => { send = fn; return () => { stops++ } } }, () => assert.fail("stopped"))
  unsubscribe()
  unsubscribe()
  send(data)
  assert.equal(stops, 1)
})

test("Tauri subscription credit requires the native variant, Studio-only emission, payload type and live consumer", () => {
  const events = tauriRegistry(read).filter(row => row.transport === "subscription")
  for (const [method, type] of [["onMenuAction", "DesktopRendererAction"], ["hostLoad.onSnapshot", "HostLoadSnapshot"]]) {
    const row = events.find(item => item.methodName === method)
    assert.equal(row?.signature?.frame, type)
    assert.equal(row?.native.length, 2)
    assert.ok(row && "witnesses" in row && Array.isArray(row.witnesses))
    assert.equal(row.witnesses.length, 2)
  }
  assert.equal(projectSubscriptions(read, "").size, 0)
  const mutations = [
    [shellRepliesFile, '"new-chat"', '"another"'],
    [shellRepliesFile, '"find"', '"back"'],
    [menu, "MENU_ACTION_EVENT,\n                action,", 'MENU_ACTION_EVENT,\n                "back",'],
    [menu, "tauri::EventTarget::webview_window(MAIN_STUDIO_LABEL)", 'tauri::EventTarget::webview_window("other")'],
    [root + "host_bridge.rs", "crate::host_load::HOST_LOAD_EVENT", "crate::menu::MENU_ACTION_EVENT"],
    [root + "host_load.rs", "move |snapshot: &HostLoadSnapshot|", "move |snapshot: &str|"],
    [sample, "pub sampled_at: i64", "pub sampled_at: String"],
    [sample, "pub host_name: String", "pub other_name: String"],
    [js, "onMenuAction: (callback)", "onSomething: (callback)"],
    [js, "adapt(event.payload)", "adapt(event)"],
    [client, "input.handlerRef.current(action)", 'input.handlerRef.current("find")'],
    ["lib/desktop/codevalancheHostLoad.ts", "subscribeDesktopLoad(bridge,", "bridge.onSnapshot("],
    ["app/studio/_components/codevalancheStudioPaneMenuActions.ts", '"open-terminal": {', '"another": {'],
    [types, "if (sample) callback(sample)", "callback(value)"],
  ]
  for (const [file, from, to] of mutations) {
    const raw = read(file)
    assert.ok(raw.includes(from), file + " " + from)
    const changed = (name: string) => name === file ? raw.replace(from, to) : read(name)
    assert.throws(() => projectSubscriptions(changed, changed(types)), /Desktop subscription|Host load/, file + " " + from)
  }
  const rename = (file: string) => file === shellRepliesFile ? read(file).replace('"find"', '"find-next"') : read(file)
  assert.notDeepEqual(desktopSubscriptionLines(rename), desktopSubscriptionLines(read))
})

test("each native menu action, sample field, field type, enum member, version and row limit has an independent witness", () => {
  const sources = new Map<string, string>()
  function cached(file: string) {
    if (!sources.has(file)) sources.set(file, read(file))
    return sources.get(file)!
  }
  const generated = cached(types)
  const checks = { actions: 0, fields: 0, types: 0, variants: 0, constants: 0 }
  function reject(file: string, match: RegExpMatchArray, replacement: string) {
    const source = cached(file), offset = match.index!
    assert.notEqual(match[0], replacement)
    const damaged = source.slice(0, offset) + replacement + source.slice(offset + match[0].length)
    assert.throws(() => projectSubscriptions((path: string) => path === file ? damaged : cached(path), generated),
      /Desktop subscription|Host load/, match[0])
  }
  const template = cached(shellRepliesFile)
  const actions: string[] = JSON.parse(template).events["codevalanche-desktop:menu-action"].enum
  for (const name of actions) {
    const action = template.match(new RegExp(JSON.stringify(name)))!
    reject(shellRepliesFile, action, '"unbound-action"')
    checks.actions++
  }
  const schema = cached(sample).split("#[cfg(test)]")[0]
  for (const field of schema.matchAll(/^    pub (\w+): (\w+(?:<\w+>)?),$/gmu)) {
    reject(sample, field, "    pub changed_" + field[1] + ": " + field[2] + ",")
    checks.fields++
    reject(sample, field, "    pub " + field[1] + ": " + (field[2] === "bool" ? "String" : "bool") + ",")
    checks.types++
  }
  for (const item of schema.matchAll(/^    [A-Z]\w+,$/gmu)) {
    reject(sample, item, "    Another,")
    checks.variants++
  }
  for (const limit of schema.matchAll(/^pub const \w+: \w+ = \d+;$/gmu)) {
    reject(sample, limit, limit[0].replace(/\d+;$/, "20;"))
    checks.constants++
  }
  assert.equal(checks.actions, desktopRendererActions.length)
  assert.deepEqual(checks, { actions: 16, fields: 30, types: 30, variants: 7, constants: 2 })
  console.log("CV_SUBSCRIPTION_MUTATIONS " + JSON.stringify(checks))
})

test("an unchanged subscription total cannot conceal swapped evidence or a name-only signature", async () => {
  const { verifyOperationGaps } = await import("../../scripts/contracts/check-agent-actions.mjs")
  const rows = tauriRegistry(read).filter(row => row.explicitUi)
  const projected = rows.filter(row => row.transport === "subscription" && row.signature)
  const a = projected.find(row => row.methodName === "onMenuAction")!
  const b = projected.find(row => row.methodName === "hostLoad.onSnapshot")!
  assert.ok("witnesses" in a && Array.isArray(a.witnesses))
  assert.ok("witnesses" in b && Array.isArray(b.witnesses))
  const verify = (overrides: object) => verifyOperationGaps({
    operations: rows.map(row => row === a ? { ...a, ...overrides } : row),
    outside: [], summary: { subscriptions: rows.filter(row => row.transport === "subscription").length },
  })
  assert.equal(verify({}).unprojectedSubscriptions, rows.filter(row => row.transport === "subscription" && !row.signature).length)
  for (const invalid of [{ signature: { frame: a.signature.frame } }, { signature: b.signature }, { witnesses: b.witnesses },
    { witnesses: [a.witnesses[0]] }, { native: b.native }, { methodName: b.methodName }, { id: b.id }]) {
    assert.throws(() => verify(invalid), /unprojectedSubscriptions|repeated subscription/)
  }
})

const capabilities = { systemRequiredRequest: true, lidPolicyRead: false }
const scope = { scope: "system_required_only", preventsIdleSleep: true, preventsDisplaySleep: false, overridesManualSleep: false,
  overridesLidClose: false, overridesShutdown: false, overridesLowBattery: false, overridesPolicy: false, executesWhileSuspended: false } as const
const ready = { type: "ready", protocolVersion: 1, pid: 3, platform: "win32", capabilities } as const
const hold = { type: "hold", held: true, activeTaskCount: 1, ...scope } as const
const released = { type: "released", held: false, reason: "release" } as const
const refusal = { type: "refusal", code: "unsupported" } as const
const status = { ...hold, type: "status", lidCloseAction: "do_nothing", powerSource: "ac", capabilities } as const
const interruption = { type: "sleepInterruption", suspendedAtMs: 1, resumedAtMs: null, activeTaskCountAtSuspend: 1,
  executedWhileSuspended: false, reconciled: true } as const
const quiet = { ...interruption, resumedAtMs: 2, activeTaskCountAtSuspend: 0, reconciled: false }
const powerFrames = [ready, hold, released, refusal, status, interruption, quiet] satisfies DesktopPowerEvent[]

test("the power subscription validates every native variant and both sources of interruptions", () => {
  for (const frame of powerFrames) {
    assert.deepEqual(desktopPowerEvent(frame), frame)
    assert.equal(desktopPowerEvent({ ...frame, extra: true }), null)
    for (const key of Object.keys(frame)) {
      const row = { ...frame }
      Reflect.deleteProperty(row, key)
      assert.equal(desktopPowerEvent(row), null, key)
    }
  }
  let reads = 0
  for (const value of [
    null, [], "sleepInterruption", { ...ready, pid: 0 }, { ...ready, protocolVersion: 2 }, { ...ready, pid: 2 ** 32 },
    { ...ready, platform: "\u0085" }, { ...ready, capabilities: { ...capabilities, other: 1 } }, { ...hold, activeTaskCount: 0 },
    { ...hold, overridesPolicy: true }, { ...hold, held: false }, { ...hold, activeTaskCount: 2 ** 32 },
    { ...released, reason: "" }, { ...released, held: true }, { ...refusal, code: "\u0085" },
    { ...status, held: "yes" }, { ...interruption, executedWhileSuspended: true }, { ...quiet, resumedAtMs: 2 ** 53 },
    { ...quiet, get type() { reads++; return "sleepInterruption" } },
  ]) assert.equal(desktopPowerEvent(value), null)
  assert.equal(reads, 0)
})

test("only sleep reaches Studio and retained power listeners stop exactly once", async () => {
  const { api, emit, detached } = bridge()
  const channel = /\("power\.onEvent", "([^"]+)"\)/u.exec(read(root + "host_bridge.rs"))![1]
  const seen: DesktopPowerEvent[] = []
  const saved = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { value: { codevalancheDesktop: api }, configurable: true })
  try {
    const off = subscribeCodevalancheDesktopPowerEvents(event => seen.push(event))
    for (const frame of powerFrames) emit(channel, frame)
    emit(channel, { ...interruption, executedWhileSuspended: true })
    off()
    off()
    emit(channel, interruption)
    assert.deepEqual(seen, [interruption, quiet])
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(detached, [channel])
  } finally {
    if (saved) Object.defineProperty(globalThis, "window", saved)
    else Reflect.deleteProperty(globalThis, "window")
  }
})

test("power signatures reject a detached host, detector, authority, channel or Studio reader", () => {
  const row = tauriRegistry(read).find(item => item.methodName === "power.onEvent")
  assert.equal(row?.signature?.frame, "DesktopPowerEvent")
  assert.equal(row?.native.length, 2)
  assert.ok(row && "witnesses" in row && Array.isArray(row.witnesses))
  assert.equal(row.witnesses.length, 2)
  const host = "desktop/native/rust/codevalanche-windows-power/src/lib.rs"
  const auth = root + "commands/authorities/"
  const detector = auth + "power_events.rs"
  const changes = [
    [host, "pub pid: u32", "pub pid: u64"], [host, "pub protocol_version: u32", "pub version: u32"],
    [host, 'kind: "hold"', 'kind: "reserve"'], [host, "pub reason: &'static str", "pub reason: String"],
    [host, "pub code: String", "pub refusal_code: String"],
    [host, "POWER_PROTOCOL_VERSION: u32 = 1", "POWER_PROTOCOL_VERSION: u32 = 2"],
    [auth + "power.rs", "sink(frame.clone());", "drop(frame.clone());"],
    [auth + "power.rs", '"refusal" => {', '"unknown" => {'],
    [auth + "mod.rs", "event_sink: config.power_event_sink.clone()", "event_sink: power::null_event_sink()"],
    [auth + "mod.rs", "\n        sink: config.power_event_sink.clone()", "\n        sink: power::null_event_sink()"],
    [detector, "executed_while_suspended: Flag", "executed_while_suspended: true"],
    [detector, "reconciled: active_task_count_at_suspend > 0", "reconciled: true"],
    [detector, "native_sink(sleep_interruption_frame", "drop(sleep_interruption_frame"],
    [detector, "\n                            sink(sleep_interruption_frame", "\n                            drop(sleep_interruption_frame"],
    [root + "lib.rs", 'subscription_channel("power.onEvent")', 'subscription_channel("other")'],
    [root + "lib.rs", "app.clone(), power_channel", "app.clone(), other_channel"],
    [js, "subscribe('codevalanche-desktop:power-event'", "subscribe('another'"],
    ["lib/desktop/codevalancheDesktopPowerClient.ts", 'event.type === "sleepInterruption"', 'event.type === "hold"'],
    ["app/studio/_components/useCodevalancheDesktopSleepInterruption.ts", "setInterruption(frame)", "setInterruption(null)"],
    [types, "const powerProtocol = 1", "const powerProtocol = 2"],
  ]
  for (const [file, from, to] of changes) {
    assert.ok(read(file).includes(from), from)
    const changed = (name: string) => name === file ? read(name).replace(from, to) : read(name)
    assert.throws(() => projectSubscriptions(changed, changed(types)), /Desktop (subscription|power)/, from)
  }
  console.log("CV_POWER_EVENT_MUTATIONS " + changes.length)
})

test("PTY delivers complete UTF-8 data, the final fragment and exit, then stops after unsubscribe", async () => {
  const { api, emit, detached } = bridge()
  const channel = /\("pty\.subscribe", "([^"]+)"\)/u.exec(read(root + "host_bridge.rs"))![1]
  const seen: DesktopPtyEvent[] = []
  const saved = Object.getOwnPropertyDescriptor(globalThis, "codevalancheDesktop")
  Object.defineProperty(globalThis, "codevalancheDesktop", { value: api, configurable: true })
  try {
    const pty = resolveCodevalancheDesktopPtyBridge()
    assert.ok(pty)
    const stop = pty.subscribe(event => seen.push(event))
    const drops = { droppedBytes: 4, droppedChunks: 1 }
    const sessionId = "pty_lab"
    const data = { type: "data", sessionId, data: "ă😀", fromOffset: 3, toOffset: 9, drops } satisfies DesktopPtyEvent
    const tail = { ...data, data: "ș", fromOffset: 9, toOffset: 11, drops: null }
    const exit = { type: "exit", sessionId, exitCode: null, signal: null, endedAt: "2026-01-02T03:04:05.000Z",
      closedByUser: true, totalDrops: drops, redactedSpans: 0, nativeOperationResults: [], redactionFailedBytes: 0 } satisfies DesktopPtyEvent
    for (const event of [data, exit]) {
      for (const key of Object.keys(event)) {
        const row = { ...event }
        Reflect.deleteProperty(row, key)
        emit(channel, row)
      }
    }
    for (const event of [
      null, { ...data, sessionId: "?" }, { ...data, data: "\ud800", toOffset: 6 }, { ...data, data: "\udc00", toOffset: 6 },
      { ...data, toOffset: 6 }, { ...data, drops: { ...drops, droppedChunks: -1 } }, { ...data, extra: true },
      { ...exit, closedByUser: 1 }, { ...exit, nativeOperationResults: [0] }, { ...exit, exitCode: 2 ** 53 },
      { ...exit, signal: "SIGTERM" }, { ...exit, totalDrops: null },
    ]) emit(channel, event)
    emit(channel, data)
    emit(channel, tail)
    emit(channel, exit)
    stop()
    stop()
    emit(channel, data)
    emit(channel, exit)
    assert.deepEqual(seen, [data, tail, exit])
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(detached, [channel])
  } finally {
    if (saved) Object.defineProperty(globalThis, "codevalancheDesktop", saved)
    else Reflect.deleteProperty(globalThis, "codevalancheDesktop")
  }
})

test("PTY subscription evidence requires the native sink, final data before exit, projection and Studio routing", () => {
  const row = tauriRegistry(read).find(item => item.methodName === "pty.subscribe")
  assert.equal(row?.signature?.frame, "DesktopPtyEvent")
  assert.equal(row?.native.length, 2)
  assert.ok(row && "witnesses" in row && Array.isArray(row.witnesses))
  assert.equal(row.witnesses.length, 2)
  const host = root + "commands/authorities/pty/host_session.rs"
  const hook = "app/studio/_components/useCodevalancheStudioPtySessions.ts"
  const changes = [
    [root + "lib.rs", 'subscription_channel("pty.subscribe")', 'subscription_channel("other")'],
    [root + "lib.rs", "app.clone(), pty_channel", "app.clone(), other_channel"],
    [root + "commands/authorities/mod.rs", "frame_sink: config.frame_sink.clone()", "frame_sink: another()"],
    [host, "let sink = self.config.frame_sink.clone();", "let sink = another();"],
    [host, "let placed = runtime.replay.append(&redacted.text);", "let placed = other();"],
    [host, 'data: &redacted.text', 'data: &another.text'],
    [host, 'from_offset: placed.start_offset', 'from_offset: placed.end_offset'],
    [host, "let tail_frame = Self::publish_redacted", "let tail_frame = Self::other"],
    [host, "sink(settlement.exit_frame);", "drop(settlement.exit_frame);"],
    [host, 'signal: ()', 'signal: 0'],
    [js, "subscribe('codevalanche-desktop:pty-event'", "subscribe('other'"],
    ["lib/desktop/codevalancheDesktopPtyClient.ts", "...createDesktopPtyStream(pty)", "...other(pty)"],
    [hook, "return bridge.subscribe(", "return other.subscribe("],
    [hook, "routeCodevalancheDesktopPtyFrame(visibleTabsRef.current, event)", "ignore(event)"],
    [hook, "releaseSessionResources(event.sessionId, event.closedByUser)", "ignore(event)"],
    [types, "const event = readPtyEvent(raw)", "const event = raw"],
  ]
  for (const [file, from, to] of changes) {
    const text = read(file)
    assert.ok(text.includes(from), from)
    const changed = (name: string) => name === file ? text.replace(from, to) : read(name)
    assert.throws(() => projectSubscriptions(changed, changed(types)), /Desktop (subscription|PTY)/, from)
  }
  console.log("CV_PTY_EVENT_MUTATIONS " + changes.length)
})
