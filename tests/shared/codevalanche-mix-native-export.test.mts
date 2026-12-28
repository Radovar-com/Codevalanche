import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { nativeExport } from "../../app/studio/_components/video/media/nativeExport.ts"
import { removeSpool } from "../../app/studio/_components/video/media/exportSpool.ts"

type Invoke = Parameters<typeof nativeExport>[0]
type Input = Parameters<typeof nativeExport>[1]
type Raw = (command: string, args: any, options?: { headers: Record<string, string> }) => Promise<unknown>
const id = "0123456789abcdef".repeat(2)
const chunk = 1024 * 1024
const root = new URL("../../desktop/src-tauri/", import.meta.url)
const read = (file: string) => readFileSync(new URL(file, root), "utf8")
const script = read("src/desktop-host-bridge.js")

// Execute the actual injected script. Only the WebView boundary is replaced.
// Use the same typed-array constructor on both sides, as in one WebView realm.
function bridge(invoke: Raw, platform = "windows"): Invoke {
  const window = { __TAURI_INTERNALS__: { invoke, transformCallback: () => 1 } }
  const js = script.replaceAll("__PLATFORM__", platform)
    .replaceAll("__RENDERER_DRAWS_CONTROLS__", "true")
    .replaceAll("__STRIP_HEIGHT__", "32")
    .replaceAll("__MOBILE_BRIDGE_AVAILABLE__", "false")
    .replaceAll("__DEVELOPER_TOOLS_AVAILABLE__", "false")
    .replaceAll("__MENU_ACTION_EVENT__", "test-menu")
    .replaceAll("__DRAG_REGION_ATTRIBUTE__", "data-drag")
  return runInNewContext(js + "\nwindow.codevalancheDesktop.windowControls.mixExport", { window, Uint8Array })
}

const input = (signal: AbortSignal): Input => ({
  source: new File([new Uint8Array(chunk).fill(127), new Uint8Array([0, 255, 128])], "example.mp4", { type: "video/mp4" }),
  history: { sourceDurationMs: 30064, present: { segments: [{ id: "s0", startMs: 0, endMs: 30064 }], variants: [] } },
  variant: { platform: "youtube", mode: "fill", position: .25 },
  hasAudio: false, signal,
})
const stats = { bytes: chunk + 3, frames: 902, sourceFrames: 139, durationMs: 30064, elapsedMs: 12, hardwareReported: true }

test("Mix raw bridge preserves binary chunks, headers, request shape and exact result bytes", async () => {
  const calls: string[] = [], offsets: number[] = [], received: Uint8Array[] = []
  const src = input(new AbortController().signal)
  const output = new Uint8Array(chunk + 3).fill(29)
  output.set([255, 0, 128], chunk)
  const invoke = bridge(async (cmd, args, options) => {
    calls.push(cmd)
    if (cmd === "mix_export_open") { assert.deepEqual(args, { bytes: chunk + 3 }); return id }
    if (cmd === "mix_export_append") {
      assert.ok(args instanceof Uint8Array)
      assert.deepEqual(Object.keys(options!.headers).sort(), ["x-mix-id", "x-mix-offset"])
      assert.equal(options!.headers["x-mix-id"], id)
      assert.equal(options!.headers["x-mix-offset"], String(received.length * chunk))
      received.push(args)
      return
    }
    assert.equal(options, undefined)
    if (cmd === "mix_export_run") {
      assert.deepEqual(args, { request: { sourceId: id, durationMs: 30064, mode: "silent-fill-30-v1",
        width: 1920, height: 1080, bitrate: 8_000_000, position: .25 } })
      return stats
    }
    if (cmd === "mix_export_read") {
      assert.deepEqual(args, { sourceId: id, offset: offsets.length * chunk })
      offsets.push(args.offset)
      return output.slice(args.offset, args.offset + chunk).buffer
    }
    assert.equal(cmd, "mix_export_close")
    assert.deepEqual(args, { sourceId: id })
  })
  const result = await nativeExport(invoke, src)
  assert.ok(result)
  assert.deepEqual(calls, ["open", "append", "append", "run", "read", "read", "close"].map(op => "mix_export_" + op))
  assert.deepEqual(received.map(b => b.length), [chunk, 3])
  assert.deepEqual(Buffer.concat(received), Buffer.from(await src.source.arrayBuffer()))
  assert.equal(result.blob.type, "video/mp4")
  assert.deepEqual(new Uint8Array(await result.blob.arrayBuffer()), output)
  assert.equal(result.stats, stats)
})

for (const stage of ["open", "append", "run", "read"]) {
  test("Mix cancellation during " + stage + " closes exactly once and never returns a stale file", async () => {
    const controller = new AbortController()
    const calls: string[] = []
    const invoke = bridge(async (cmd, args) => {
      calls.push(cmd)
      if (cmd === "mix_export_close") { assert.equal(args.sourceId, id); return }
      if (cmd === "mix_export_" + stage) controller.abort()
      if (cmd === "mix_export_open") return id
      if (cmd === "mix_export_run") return stats
      if (cmd === "mix_export_read") return new ArrayBuffer(chunk)
    })
    await assert.rejects(nativeExport(invoke, input(controller.signal)), { name: "AbortError" })
    assert.deepEqual(calls.slice(-2), ["mix_export_" + stage, "mix_export_close"])
    assert.equal(calls.filter(s => s === "mix_export_close").length, 1)
  })
}

test("Mix rejects malformed raw calls and exposes no native export outside Windows", async () => {
  let calls = 0
  const raw = async () => { calls++ }
  const invoke = bridge(raw)
  for (const os of ["linux", "macos"]) assert.equal(bridge(raw, os), undefined)
  const headers = { "x-mix-id": id, "x-mix-offset": "0" }
  await assert.rejects(invoke("window_close"), /mix_export_invalid/)
  for (const body of [new Uint8Array(), new Uint8Array(chunk + 1), { path: "not-an-input" }]) {
    await assert.rejects(invoke("mix_export_append", body, { headers }), /mix_export_invalid/)
  }
  for (const bad of [{ "x-mix-id": "../bad" }, { "x-mix-offset": "-1" }]) {
    await assert.rejects(invoke("mix_export_append", new Uint8Array(1), { headers: { ...headers, ...bad } }), /mix_export_invalid/)
  }
  const src = input(new AbortController().signal)
  for (const hasAudio of [true, undefined]) assert.equal(await nativeExport(invoke, { ...src, hasAudio }), null)
  assert.equal(await nativeExport(invoke, { ...src, variant: { ...src.variant, mode: "fit" } }), null)
  assert.equal(calls, 0)
})

test("Mix truncated output falls back and releases the host job", async () => {
  const calls: string[] = []
  const invoke = bridge(async cmd => {
    calls.push(cmd)
    if (cmd === "mix_export_open") return id
    if (cmd === "mix_export_run") return stats
    if (cmd === "mix_export_read") return new ArrayBuffer(chunk - 1)
  })
  assert.equal(await nativeExport(invoke, input(new AbortController().signal)), null)
  assert.deepEqual(calls.slice(-2), ["mix_export_read", "mix_export_close"])
})

test("Mix command names match the ACL, registry, build manifest, handlers and two host modules", () => {
  const capability = JSON.parse(read("capabilities/main.json"))
  assert.deepEqual(capability.windows, ["main-studio"])
  assert.ok(capability.permissions.includes("desktop-host"))
  assert.equal(read("src/commands/mix_export/host.rs").split("authorize_studio_caller(&window, &shell)?").length, 6)
  const registered = read("src/lib.rs").split("tauri::generate_handler![")[1].split("]")[0]
  for (const op of ["open", "append", "run", "read", "close"]) {
    const name = "mix_export_" + op
    for (const file of ["build.rs", "permissions/desktop-host.toml", "src/host_bridge.rs"])
      assert.equal(read(file).split('"' + name + '"').length, 2, file + " " + name)
    assert.equal(registered.split("commands::mix_export_host::" + name + ",").length, 2)
    assert.ok(read("src/commands/mix_export/host.rs").includes("pub async fn " + name + "("))
    assert.ok(read("src/commands/mix_export/unavailable.rs").includes("unsupported!(" + name + ")"))
  }
})

for (const mode of ["success", "denied", "collision", "quota", "short-file", "abort-write", "abort-close"]) {
  test("Mix native OPFS " + mode, async t => {
    const controller = new AbortController()
    const spoolId = crypto.randomUUID()
    const name = "cv-mix-spool-v1-" + spoolId + ".avc"
    const events: string[] = []
    let exists = mode === "collision"
    const blocks: ArrayBuffer[] = []
    const root = {
      async getFileHandle(key: string, opt?: { create?: boolean }) {
        assert.equal(key, name)
        if (!exists && !opt?.create) throw new DOMException("", "NotFoundError")
        if (opt?.create) { assert.equal(exists, false); exists = true }
        return {
          async createWritable() {
            events.push("open")
            if (mode === "denied") throw new DOMException("", "NotAllowedError")
            return {
              async write(data: ArrayBuffer) {
                events.push("write")
                if (mode === "quota") throw new DOMException("", "QuotaExceededError")
                if (mode === "abort-write") controller.abort()
                blocks.push(data)
              },
              async close() { events.push("commit") },
              async abort() { events.push("abort") },
            }
          },
          async getFile() {
            assert.equal(events.at(-1), "commit")
            return new File(mode === "short-file" ? [] : blocks, key)
          },
        }
      },
      async removeEntry(key: string) {
        assert.equal(key, name)
        assert.ok(exists)
        exists = false
        events.push("remove")
      },
    }
    const previous = Object.getOwnPropertyDescriptor(navigator, "storage")
    Object.defineProperty(navigator, "storage", { configurable: true, value: { getDirectory: async () => root } })
    t.after(() => {
      if (previous) Object.defineProperty(navigator, "storage", previous)
      else Reflect.deleteProperty(navigator, "storage")
    })
    const output = new Uint8Array(stats.bytes).fill(192)
    output.set([0, 255, 17], chunk)
    const invoke = bridge(async (cmd, args) => {
      if (cmd === "mix_export_open") return id
      if (cmd === "mix_export_run") return stats
      if (cmd === "mix_export_close") {
        events.push("host-close")
        if (mode === "abort-close") controller.abort()
      }
      if (cmd === "mix_export_read") {
        events.push("read")
        return output.slice(args.offset, args.offset + chunk).buffer
      }
    })
    const pending = nativeExport(invoke, { ...input(controller.signal), spoolId })
    if (mode.startsWith("abort")) {
      await assert.rejects(pending, { name: "AbortError" })
    } else if (mode === "quota" || mode === "short-file") {
      assert.equal(await pending, null)
    } else {
      const result = await pending
      assert.ok(result)
      assert.deepEqual(new Uint8Array(await result.blob.arrayBuffer()), output)
      assert.equal(result.blob.type, "video/mp4")
      if (mode === "success") {
        assert.equal(result.spoolId, spoolId)
        assert.ok(exists)
        assert.deepEqual(blocks.map(b => b.byteLength), [chunk, 3])
        assert.deepEqual(events, ["open", "read", "write", "read", "write", "commit", "host-close"])
        await removeSpool(spoolId)
      } else {
        assert.equal(result.spoolId, undefined)
        assert.equal(blocks.length, 0)
      }
    }
    assert.equal(exists, mode === "collision")
    assert.equal(events.filter(x => x === "remove").length, mode === "collision" ? 0 : 1)
    assert.equal(events.filter(x => x === "host-close").length, 1)
    if (mode === "quota" || mode === "abort-write") assert.equal(events.filter(x => x === "read").length, 1)
  })
}
