import test from "node:test"
import assert from "node:assert/strict"
import {
  desktopBadgeLimit, invokeDesktopBadge, invokeDesktopIconSet, readDesktopNotification,
} from "../../lib/desktop/codevalancheDesktopAppearanceContract.ts"
import {
  isCodevalancheDesktopHostNotificationPublishRequest as accepts,
  isCodevalancheDesktopHostNotificationPublishResult as acceptsResult,
} from "../../lib/desktop/host-contract/codevalancheDesktopHostAppShellSchemas.ts"
import { appearance } from "../../lib/generated/contracts/desktop-host/appearance.ts"
import {
  BOOT_MILESTONE_MAX_DETAIL_KEYS, BOOT_MILESTONE_MAX_DETAIL_STRING, BOOT_MILESTONE_RESERVED_DETAIL_KEYS,
  RENDERER_BOOT_MILESTONES,
} from "../../lib/generated/contracts/wire-constants/wire-constants.ts"

test("the historical boot request reader and compiled host agree", () => {
  const request = appearance.boot_report_milestone.request
  assert.deepEqual(request.event, RENDERER_BOOT_MILESTONES)
  assert.deepEqual(request.reserved, BOOT_MILESTONE_RESERVED_DETAIL_KEYS)
  assert.equal(request.maxScalars, BOOT_MILESTONE_MAX_DETAIL_STRING)
  assert.equal(request.maxKeys, BOOT_MILESTONE_MAX_DETAIL_KEYS)
})

test("only an exact acknowledgement confirms a badge update, including clearing it", async () => {
  for (const count of [0, desktopBadgeLimit]) {
    const reply = { ok: true, count, applied: true }
    assert.deepEqual(await invokeDesktopBadge(() => reply, count), reply)
    for (const invalid of [{ ...reply, count: 1 }, { ...reply, applied: false }, { ...reply, extra: true },
      { ...reply, get count(): never { throw Error("getter") } }]) {
      assert.deepEqual(await invokeDesktopBadge(() => invalid, count), { ok: false, kind: "invalid" })
    }
  }
  for (const count of [-1, 0.1, desktopBadgeLimit + 1, NaN, Infinity]) {
    assert.deepEqual(await invokeDesktopBadge(() => assert.fail("unexpected update"), count), { ok: false, kind: "invalid" })
  }
  const legacy = { ok: false, error: "older_host" }
  assert.deepEqual(await invokeDesktopBadge(() => legacy, 1), { ...legacy, kind: "refused" })
  assert.deepEqual(await invokeDesktopBadge(() => { throw Error("interrupted") }, 1), { ok: false, kind: "unavailable" })
})

test("older apply failures retain both independent persistence flags", async () => {
  const reply = { iconId: "blue", ok: false, persisted: true, applied: [], skipped: ["dock"],
    error: "app_icon_apply_failed", rollback: { persisted: false, applied: true } }
  assert.deepEqual(await invokeDesktopIconSet(async () => reply, "blue"), { ...reply, kind: "refused" })
  assert.deepEqual(await invokeDesktopIconSet(async () => reply, "light"), { ok: false, kind: "invalid" })
  const bad = { ...reply, rollback: { ...reply.rollback, applied: 1 } }
  assert.deepEqual(await invokeDesktopIconSet(async () => bad, "blue"), { ok: false, kind: "invalid" })
})

test("notification request identities use UTF-16, with approvalId optional", () => {
  const input = { event: "approval", eventId: "event", providerTaskId: "run", workspaceId: "w",
    conversationId: "c", workspaceName: "" }
  assert.equal(accepts(input), true)
  for (const [key, max] of Object.entries(appearance.notifications_publish.request)) {
    if (typeof max !== "number") continue
    const value = "😀".repeat(Math.floor(max / 2)) + "a".repeat(max % 2)
    assert.equal(accepts({ ...input, [key]: value }), true)
    assert.equal(accepts({ ...input, [key]: value + "x" }), false)
  }
  assert.equal(accepts({ ...input, event: "new" }), false)
  assert.equal(accepts({ ...input, approvalId: "" }), false)
})

test("published events keep muted sound, partial acknowledgements and retired failures", () => {
  const muted = { ok: true, delivered: false, muted: true, deduplicated: false, playSound: true,
    href: "/studio?workspaceId=w&conversationId=c" }
  for (const body of [muted, { ...muted, muted: false }, { ok: true, playSound: true }]) {
    assert.deepEqual(readDesktopNotification(body), body)
  }
  const retired = { ok: false, error: "notification_state_write_failed" }
  assert.equal(acceptsResult(retired), true)
  assert.deepEqual(readDesktopNotification(retired), { ...retired, kind: "refused" })
  for (const invalid of [{ ...muted, delivered: true }, { ...muted, playSound: 1 }, { ...muted, path: "extra" },
    { ok: true, get playSound(): never { throw Error("getter") } }]) assert.deepEqual(readDesktopNotification(invalid), { ok: false, kind: "invalid" })
})
