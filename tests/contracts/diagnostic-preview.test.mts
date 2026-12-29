import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { exportCodevalancheLogs } from "../../lib/desktop/exportLogs/codevalancheExportLogsClient.ts"
import { diagnosticPreviewOutput, renderDiagnosticPreview, verifyDiagnosticExport } from "../../scripts/contracts/generate-diagnostic-preview.mjs"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const token = "a".repeat(48)
const files = [
  ["versions.json", "versions"], ["app-log.txt", "appLog"], ["sidecar-log.txt", "sidecarLog"],
  ["engine-host-log.txt", "engineHostLog"], ["local-engine-log.txt", "localEngineLog"],
  ["local-models.json", "localModels"], ["settings.json", "settings"],
].map(([path, kind]) => ({ path, kind, contents: "synthetic", truncated: kind === "appLog" }))
const preview = { files, unavailable: [] }
const prepared = { ok: true, token, preview }
const rejection = { ok: false, stage: "prepare", code: null }

async function attempt(payload: unknown, options: { status?: number; failDiscard?: boolean; refuseDownload?: boolean; download?: () => Response } = {}) {
  const calls: unknown[] = []
  let saves = 0
  const result = await exportCodevalancheLogs("Example", {
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init.body))
      calls.push(body)
      if (body.action === "prepare") return Response.json(payload, { status: options.status ?? 200 })
      if (body.action === "discard") {
        if (options.failDiscard) throw Error("synthetic refusal")
        return Response.json({ ok: true })
      }
      if (options.download) return options.download()
      if (options.refuseDownload) return Response.json({ ok: false, error: "diagnostic_export_failed" }, { status: 400 })
      const bytes = new Uint8Array(32)
      bytes.set([80, 75, 3, 4])
      return new Response(bytes, { headers: { "content-type": "application/zip" } })
    },
    save: async () => { saves++; return { ok: true, cancelled: false } },
  })
  return { calls, saves, result }
}

const prepare = { action: "prepare" }
const discard = { action: "discard", token }
const download = (selected: string[]) => ({ action: "download", token, selected })

test("null file never escapes the client and releases only the successfully prepared snapshot", async () => {
  for (const failDiscard of [false, true]) {
    const actual = await attempt({ ...prepared, preview: { files: [null] } }, { failDiscard })
    assert.deepEqual(actual, { calls: [prepare, discard], saves: 0, result: rejection })
  }
})

test("complete, unavailable and paths-only replies select exactly the declared files", async () => {
  const pair = [files[0]!, files[5]!]
  const unavailable = files.filter(row => !pair.includes(row)).map(row => row.kind)
  for (const value of [preview, { files: pair, unavailable }, { files: [{ path: "versions.json" }] }]) {
    const actual = await attempt({ ...prepared, preview: value })
    assert.deepEqual(actual, { calls: [prepare, download(value.files.map(row => row.path!))], saves: 1,
      result: { ok: true, cancelled: false } })
  }
  const rejected = await attempt(prepared, { refuseDownload: true })
  assert.deepEqual(rejected, { calls: [prepare, download(files.map(row => row.path!)), discard], saves: 0,
    result: { ok: false, stage: "save", code: "diagnostic_export_failed" } })
})

test("incomplete or contradictory previews are never downloaded, even partially", async () => {
  const paths = [{ path: "versions.json" }]
  const broken = [undefined, null, {}, { files: 1 }, { files: [] }, { files: [1] }, { files: [{}] },
    { files: [paths[0], paths[0]] }, { files: [paths[0], files[1]] }, { files: [files[0]] },
    { files: paths, unavailable: [] }, { files: Array(8).fill(paths[0]) },
    { files: files.slice(1), unavailable: ["versions"] }, { files: files.slice(1), unavailable: ["appLog"] },
    { files: files.slice(1), unavailable: ["future"] }, { files: files.slice(2), unavailable: ["appLog", "appLog"] },
    ...[null, 3, "", "../a.txt", "unknown.txt", "x".repeat(61)].map(path => ({ files: [{ path }] })),
    ...[{ kind: "appLog" }, { contents: 2 }, { truncated: 1 }, { path: "settings.json" }].map(change =>
      ({ ...preview, files: [{ ...files[0], ...change }, ...files.slice(1)] }))]
  for (const candidate of broken) {
    assert.deepEqual(await attempt({ ...prepared, preview: candidate }),
      { calls: [prepare, discard], saves: 0, result: rejection })
  }
  for (const hint of [{ reason: "action-failed" }, { code: "operation_failed" }, { errorInfo: {} }, { error: {} }]) {
    assert.deepEqual(await attempt({ ...prepared, ...hint }), { calls: [prepare, discard], saves: 0, result: rejection })
  }
})

test("unconfirmed preparations never trigger discard or use an invalid handle", async () => {
  for (const payload of [null, {}, { ...prepared, ok: false }, { ...prepared, ok: "true" },
    ...["", "0".repeat(47), "0".repeat(49), "A".repeat(48), null, 3].map(token => ({ ...prepared, token }))]) {
    assert.deepEqual(await attempt(payload), { calls: [prepare], saves: 0, result: rejection })
  }
  assert.deepEqual(await attempt(prepared, { status: 400 }), { calls: [prepare], saves: 0, result: rejection })
  const error = "diagnostic_export_failed"
  assert.deepEqual(await attempt({ ...prepared, ok: false, error }, { status: 400 }),
    { calls: [prepare], saves: 0, result: { ...rejection, code: error } })
  assert.deepEqual(await attempt({ ...prepared, error }),
    { calls: [prepare, discard], saves: 0, result: { ...rejection, code: error } })
})

test("diagnostic preview generation tracks native routes, catalog and selection limits", t => {
  const expected = read(diagnosticPreviewOutput)
  assert.equal(renderDiagnosticPreview(read), expected)
  const route = "desktop/src-tauri/src/native_route_diagnostic_export.rs"
  const root = "desktop/native/rust/codevalanche-native-host/src/desktop_diagnostic_"
  const pack = root + "pack.rs", collector = root + "collector.rs"
  const cases: [string, string, string, boolean?][] = [
    [route, 'Prepared { ok: true, token, preview }', 'Prepared { ok: true, token, other: preview }'],
    [route, 'Some("discard") if', 'Some("other") if'],
    [route, '("content-type", "application/zip")', '("content-type", "other")'],
    [pack, "token.len() == 48", "token.len() == 49", true],
    [pack, "97..=102", "97..=103"],
    [pack, "items.len()<=7", "items.len()<=8", true],
    [pack, "s.len()<=60", "s.len()<=59", true],
    [collector, '("path", string(path))', '("name", string(path))'],
    [collector, '("truncated", J::Bool(truncated))', '("truncated", J::String(truncated))'],
    [collector, '("unavailable", J::Array(unavailable))', '("missing", J::Array(unavailable))'],
    [collector, '"sidecar-log.txt"', '"service-log.txt"', true],
    [collector, '"sidecar-log.txt"', '"app-log.txt"'],
    [collector, 'unavailable.push(string("settings"))', 'unavailable.push(string("other"))'],
  ]
  for (const [file, before, after, generated] of cases) {
    assert.ok(read(file).includes(before), before)
    const changed = () => renderDiagnosticPreview((path: string) => path === file ? read(path).replace(before, after) : read(path))
    if (generated) assert.notEqual(changed(), expected, before)
    else assert.throws(changed, /Diagnostic preview:/u, before)
  }
  t.diagnostic("Diagnostic preview mutations: " + cases.length)
})

test("diagnostic export never saves a provisional archive or trusts an unrelated refusal code", async () => {
  const valid = { ...prepared, preview: { files: [{ path: "versions.json" }] } }
  for (const status of [201, 202, 206]) {
    assert.deepEqual(await attempt(valid, { status }), { calls: [prepare], saves: 0, result: rejection })
  }
  assert.deepEqual(await attempt({ ...valid, errorCode: "unexpected" }),
    { calls: [prepare, discard], saves: 0, result: rejection })
  for (const status of [202, 206, 409]) {
    const reply = () => status === 409
      ? Response.json({ ok: true, error: "diagnostic_save_failed" }, { status })
      : new Response(new Uint8Array(32), { status, headers: { "content-type": "application/zip" } })
    assert.deepEqual(await attempt(valid, { download: reply }), { calls: [prepare, download(["versions.json"]), discard],
      saves: 0, result: { ok: false, stage: "save", code: null } })
  }
  for (const body of [null, [], { error: "diagnostic_save_failed" }, { ok: true, error: "diagnostic_export_failed" },
    { ok: false, error: "unrelated" }, { ok: false, error: "diagnostic_export_failed", errorCode: "different" }]) {
    const result = await attempt(valid, { download: () => Response.json(body, { status: 400 }) })
    assert.deepEqual(result.result, { ok: false, stage: "save", code: null })
  }
})

test("diagnostic export checks every native member including statuses and refusal issues", t => {
  const expected = JSON.parse(read("contracts/diagnostic-replies.json"))
  const marker = (value: unknown) => "CV_DIAGNOSTIC_REPLIES " + JSON.stringify(value)
  verifyDiagnosticExport(marker(expected), expected)
  assert.throws(() => verifyDiagnosticExport("", expected))
  assert.throws(() => verifyDiagnosticExport(marker(expected) + "\n" + marker(expected), expected))
  const copy = structuredClone(expected)
  let changed = 0
  function visit(value: unknown): void {
    if (Array.isArray(value)) return value.forEach(visit)
    if (!value || typeof value !== "object") return
    for (const [key, nested] of Object.entries(value)) {
      for (const mode of ["rename", "omit", "type"]) {
        Reflect.deleteProperty(value, key)
        if (mode === "rename") Reflect.set(value, key + "_changed", nested)
        if (mode === "type") Reflect.set(value, key, null)
        assert.throws(() => verifyDiagnosticExport(marker(copy), expected), /compiled diagnostic replies changed/u)
        changed++
        Reflect.deleteProperty(value, key + "_changed")
        Reflect.set(value, key, nested)
      }
      visit(nested)
    }
  }
  visit(copy)
  assert.equal(changed, 114)
  verifyDiagnosticExport(marker(copy), expected)
  t.diagnostic("Diagnostic reply mutations: " + changed)
})
