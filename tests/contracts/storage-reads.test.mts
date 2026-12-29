import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { settingsOutput, renderSettingsReads } from "../../scripts/contracts/generate-settings-reads.mjs"
import {
  readCodevalancheStorage, readCodevalancheDiskSpace, readCodevalancheLowDiskDismissal,
  shouldShowCodevalancheLowDiskWarning, CODEVALANCHE_LOW_DISK_SNOOZE_MS,
} from "../../lib/desktop/storage/codevalancheStorageClient.ts"
import { readCleanupOutcome, runCleanupOutcome } from "../../lib/generated/contracts/workspace-routes/cleanup-client.ts"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const reply = (value: unknown, ok = true) => async () => ({ ok, status: ok ? 200 : 500, json: async () => value })
const invalid = async () => ({ ok: true, status: 200, json: async () => { throw Error("invalid") } })
const threshold = 10 * 1024 ** 3
const disk = { totalBytes: threshold * 2, freeBytes: threshold, low: false }
const rows = ["conversations", "sessions", "runtime", "caches", "other"].map(id =>
  ({ id, bytes: 12, itemCount: 1, items: [{ name: id, bytes: 12 }] }))
const report = { ok: true, categories: rows, totalBytes: 60, partial: false, checkedAtMs: 200, profilePath: "/sample", disk }
const category = (id: string, maxBytes: number, maxAgeDays: number) => ({
  id, maxBytes, maxAgeDays, bytesBefore: 10, bytesAfter: 6, files: 2, removedFiles: 1,
  removedBytes: 4, keptRecent: 0, keptInUse: 0, failed: 0,
})
const mib = 1024 ** 2, gib = 1024 ** 3
const categories = [
  category("logs", 200 * mib, 30), category("computerUseCaptures", gib, 14), category("fsJournal", 4 * gib, 90),
  category("crashDumps", 500 * mib, 30), category("temp", gib, 7),
]
const usage = { ranAtMs: 100, durationMs: 2, dryRun: true, truncated: false, categories }
const last = { ...usage, dryRun: false }
const enabled = { ok: true, enabled: true, usage, last }

test("Storage keeps valid rows in native order and marks damaged reports partial", async () => {
  const clean = await readCodevalancheStorage({ refresh: true }, async (path, init) => {
    assert.ok(path.endsWith("/storage?refresh=1"))
    assert.equal(init?.method, "GET")
    return reply({ ...report, categories: [...rows].reverse() })()
  })
  assert.ok(!("kind" in clean) && !clean.partial)
  assert.deepEqual(clean.categories, rows)
  const bad = { ...rows[2], items: [...rows[2].items, null] }
  const mixed = await readCodevalancheStorage({}, reply({ ...report, categories: [bad, rows[1], rows[1], null, { id: "unknown", bytes: 9 }] }))
  assert.ok(!("kind" in mixed) && mixed.partial)
  assert.deepEqual(mixed.categories, [rows[1], rows[2]])
  const legacy = await readCodevalancheStorage({}, reply({ ok: true, totalBytes: 1, categories: [{ id: "sessions", bytes: 1 }] }))
  assert.equal("kind" in legacy ? undefined : legacy.categories[0].itemCount, 0)
  assert.equal("kind" in legacy ? undefined : legacy.partial, true)
  assert.deepEqual(await readCodevalancheStorage({}, reply({ ...report, categories: [null] })), { kind: "invalid" })
})

test("Storage distinguishes low space at the native threshold from contradictory values", async () => {
  assert.deepEqual(await readCodevalancheDiskSpace(async (path, init) => {
    assert.ok(path.endsWith("/storage?scope=disk"))
    assert.equal(init?.method, "GET")
    return reply({ ok: true, disk })()
  }), disk)
  const low = { ...disk, freeBytes: threshold - 1, low: true }
  assert.deepEqual(await readCodevalancheDiskSpace(reply({ ok: true, disk: low })), low)
  for (const change of [{ low: true }, { low: 0 }, { freeBytes: 1.5 }, { freeBytes: -1 }, { totalBytes: 0 }]) {
    assert.deepEqual(await readCodevalancheDiskSpace(reply({ ok: true, disk: { ...disk, ...change } })), { kind: "invalid" })
  }
  const summary = await readCodevalancheStorage({}, reply({ ...report, disk: { ...disk, low: true } }))
  assert.ok(!("kind" in summary) && summary.partial)
  assert.equal(summary.disk, null)
})

test("Storage cleanup distinguishes disabled state from missing or invalid usage", async () => {
  const disabled = { ok: true, enabled: false }
  assert.deepEqual(await readCleanupOutcome(reply(disabled)), disabled)
  assert.deepEqual(await readCleanupOutcome(reply(enabled)), enabled)
  for (const value of [{ ok: true }, { ok: true, enabled: true }, { ...enabled, enabled: false },
    { ...enabled, usage: last }, { ...enabled, code: "failed" }]) {
    assert.deepEqual(await readCleanupOutcome(reply(value)), { kind: "invalid" })
  }
  const historical = { ...last, categories: categories.map(row => ({ ...row, maxAgeDays: 99 })) }
  assert.deepEqual(await readCleanupOutcome(reply({ ...enabled, last: historical })), { ...enabled, last: historical })
  assert.deepEqual(await readCleanupOutcome(reply({ ...enabled, last: {} })), { ...enabled, last: null })
})

test("Storage cleanup receipts never report an estimate or duplicate removed bytes", async () => {
  const run = (report: unknown) => runCleanupOutcome(reply({ ok: true, report }))
  assert.deepEqual(await runCleanupOutcome(async (path, init) => {
    assert.ok(path.endsWith("/disk-cleanup"))
    assert.equal(init?.method, "POST")
    assert.equal(init?.body, JSON.stringify({ action: "run" }))
    return reply({ ok: true, report: last })()
  }), last)
  for (const change of [{ dryRun: true }, { categories: categories.slice(1) }, { categories: [categories[0], ...categories.slice(0, 4)] }]) {
    assert.deepEqual(await run({ ...last, ...change }), { kind: "invalid" })
  }
  for (const row of [{ removedFiles: 3 }, { removedBytes: 5 }, { removedBytes: "4" }, { bytesAfter: 11 }, { maxBytes: 1 }]) {
    assert.deepEqual(await run({ ...last, categories: [{ ...categories[0], ...row }, ...categories.slice(1)] }), { kind: "invalid" })
  }
})

test("Storage readers refuse interrupted JSON and transport failure with a success body", async () => {
  for (const source of [invalid, reply({ ...report, ...enabled, report: last }, false)]) {
    assert.deepEqual(await readCodevalancheStorage({}, source), { kind: "invalid" })
    assert.deepEqual(await readCodevalancheDiskSpace(source), { kind: "invalid" })
    assert.deepEqual(await readCleanupOutcome(source), { kind: "invalid" })
    assert.deepEqual(await runCleanupOutcome(source), { kind: "invalid" })
  }
})

test("Storage contracts follow native categories limits queries and report fields", () => {
  const before = read(settingsOutput)
  assert.equal(renderSettingsReads(read), before)
  const mutate = (key: string, replacement: string) => renderSettingsReads((file: string) =>
    /(?:storage_usage|native_route_storage|native_route_disk_cleanup|desktop_disk_cleanup)\.rs$/u.test(file)
      ? read(file).replaceAll(key, replacement) : read(file))
  for (const key of ['free_bytes: free', 'low: free < LOW_DISK_BYTES', 'total_bytes: walk.bytes', 'items.truncate(TOP_ITEMS)', 'item_count: count', 'items: items.into_iter()', 'worktrees: (*category',
    'checked_at_ms: now_ms', 'profile_path: profile', 'partial: walk.partial', 'disk_value(disk_space(profile))', 'query_flag(query, "scope", "disk")',
    'query_flag(query, "refresh", "1")', 'storage_usage::measure(', 'http::Method::GET', 'http::Method::POST', 'enabled: false',
    '                usage,', 'last: self.service.last_report()', 'Some(RUN_ACTION)', 'CleanupResult { ok: true, report }', '"maxBytes":cat.cap', '"maxAgeDays":cat.days',
    '"bytesAfter":remaining', '"removedBytes":removed_bytes', '"keptInUse":in_use', '"durationMs":clock.elapsed()', '"dryRun":dry', '"truncated":truncated']) {
    assert.throws(() => mutate(key, "missing"), /Settings read contract/u, key)
  }
  for (const [from, to] of [['Category::Caches => "caches"', 'Category::Caches => "cache"'], ['TOP_ITEMS: usize = 5', 'TOP_ITEMS: usize = 4'],
    ['LOW_DISK_BYTES: u64 = 10', 'LOW_DISK_BYTES: u64 = 11'], ['cap: 200 *', 'cap: 180 *'], ['days: 90,', 'days: 70,']]) {
    assert.notEqual(mutate(from, to), before, from)
  }
})

for (const status of [202, 206]) test("Storage refuses incomplete native status " + status, async () => {
  const fetch = async () => Response.json(report, { status })
  assert.deepEqual(await readCodevalancheStorage({}, fetch), { kind: "invalid" })
  assert.deepEqual(await readCodevalancheDiskSpace(fetch), { kind: "invalid" })
})

test("Storage cannot publish an older refresh after cancellation during JSON decoding", async () => {
  const controller = new AbortController()
  const result = await readCodevalancheStorage({ signal: controller.signal }, async () => ({
    ok: true, status: 200, json: async () => { controller.abort(); return report },
  }))
  assert.deepEqual(result, { kind: "unavailable" })
})

test("Storage rejects a failed envelope even when its status and disk are plausible", async () => {
  const fetch = async () => Response.json({ ...report, ...enabled, report: last, errorCode: "not_measured" })
  assert.deepEqual(await readCleanupOutcome(fetch), { kind: "invalid" })
  assert.deepEqual(await runCleanupOutcome(fetch), { kind: "invalid" })
  assert.deepEqual(await readCodevalancheStorage({}, fetch), { kind: "invalid" })
  assert.deepEqual(await readCodevalancheDiskSpace(fetch), { kind: "invalid" })
})

test("Storage dismissal reads only integer bytes and milliseconds", () => {
  const read = (atMs: number, freeBytes: number) =>
    readCodevalancheLowDiskDismissal({ getItem: () => JSON.stringify({ atMs, freeBytes }) })
  assert.deepEqual(read(0, 0), { atMs: 0, freeBytes: 0 })
  for (const invalid of [-1, 0.25, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(read(invalid, 10), null)
    assert.equal(read(2, invalid), null)
  }
})

test("Storage cannot silence low disk warnings indefinitely after the clock moves back", () => {
  const low = { ...disk, low: true, freeBytes: 20 }
  const last = { atMs: 500, freeBytes: 40 }
  assert.equal(shouldShowCodevalancheLowDiskWarning(low, last, 499), true)
  assert.equal(shouldShowCodevalancheLowDiskWarning(low, last, 500), false)
  assert.equal(shouldShowCodevalancheLowDiskWarning(low, last, 499 + CODEVALANCHE_LOW_DISK_SNOOZE_MS), false)
  assert.equal(shouldShowCodevalancheLowDiskWarning(low, last, 500 + CODEVALANCHE_LOW_DISK_SNOOZE_MS), true)
  assert.equal(shouldShowCodevalancheLowDiskWarning({ ...low, freeBytes: 19 }, last, 501), true)
})

test("Storage generator pins the GET handler and the complete HTTP response", () => {
  const path = "desktop/src-tauri/src/native_route_storage.rs"
  const source = read(path)
  for (const part of ["status: 200", '("GET", "desktop.settings_read")', "*request.method != http::Method::GET", "self.get(request.uri.query(), now_ms)"]) {
    assert.ok(source.includes(part), part)
    assert.throws(() => renderSettingsReads(file => file === path ? source.replace(part, "missing") : read(file)), /Settings read contract/u, part)
  }
})
