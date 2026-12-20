import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheDesktopUpdateRollbackNoticeView,
  CODEVALANCHE_DESKTOP_LAST_INSTALL_RETRY_DELAYS_MS,
  CODEVALANCHE_DESKTOP_UPDATE_ROLLBACK_NOTICE_DISMISSED_KEY,
  dismissCodevalancheDesktopUpdateRollbackNotice,
  normalizeCodevalancheDesktopLastInstall,
  readCodevalancheDesktopLastInstall,
  readCodevalancheDesktopLastInstallAnswer,
  readDismissedCodevalancheDesktopUpdateRollbackNotice,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateRollbackNotice.ts"
import { CODEVALANCHE_DURABLE_RENDERER_PREFERENCE_EVENT } from "../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"

// Update rollback, phase 2 (owner decision 12 Oct 2026): the renderer half of
// the notice. The native record is install_rollback_recovery.rs
// `last_install_state`; the mounted sidebar case is in
// codevalanche-studio-sidebar-update-experience.test.mts.

const ROLLED_BACK = {
  outcome: "rolled_back",
  targetVersion: "0.2.9300",
  restoredVersion: "0.2.9245",
  reason: "install_failed",
  attemptId: "journal-Local.Codevalanche.Installer.4120.88231",
} as const

test("the record is read only in the host contract's shape", () => {
  assert.deepEqual(normalizeCodevalancheDesktopLastInstall(ROLLED_BACK), ROLLED_BACK)
  assert.deepEqual(normalizeCodevalancheDesktopLastInstall({ ...ROLLED_BACK, outcome: "succeeded", restoredVersion: "" }), { ...ROLLED_BACK, outcome: "succeeded", restoredVersion: "" })
  for (const malformed of [
    null, [], "rolled_back",
    { ...ROLLED_BACK, outcome: "failed" },
    { ...ROLLED_BACK, targetVersion: "" },
    { ...ROLLED_BACK, targetVersion: "0.2 9300" },
    { ...ROLLED_BACK, restoredVersion: "../0.2.9245" },
    { ...ROLLED_BACK, attemptId: "journal-a b" },
    { ...ROLLED_BACK, attemptId: "audit-x" },
  ]) {
    assert.equal(normalizeCodevalancheDesktopLastInstall(malformed), null, JSON.stringify(malformed))
  }
  // No answer yet (a refusal has no lastInstall) is not the same as "no record".
  assert.equal(readCodevalancheDesktopLastInstallAnswer({ ok: false, error: "update_check_transport_failed" }), undefined)
  assert.equal(readCodevalancheDesktopLastInstallAnswer({ status: "idle", lastInstall: null }), null)
})

test("the native state is asked a bounded number of times, then never again", async () => {
  assert.deepEqual([...CODEVALANCHE_DESKTOP_LAST_INSTALL_RETRY_DELAYS_MS], [2_000, 5_000, 10_000, 20_000])
  const slept: number[] = []
  const sleep = async (ms: number) => { slept.push(ms) }
  let calls = 0
  const refusing = { codevalancheDesktop: { updates: { getState: async () => { calls += 1; return { ok: false, error: "update_check_transport_failed" } } } } }
  assert.equal(await readCodevalancheDesktopLastInstall({ globalLike: refusing, sleep }), null)
  assert.equal(calls, 5)
  assert.deepEqual(slept, [2_000, 5_000, 10_000, 20_000])

  calls = 0
  slept.length = 0
  const throwsThenAnswers = { codevalancheDesktop: { updates: { getState: async () => {
    calls += 1
    if (calls === 1) throw new Error("sidecar starting")
    return { status: "up-to-date", lastInstall: ROLLED_BACK }
  } } } }
  assert.deepEqual(await readCodevalancheDesktopLastInstall({ globalLike: throwsThenAnswers, sleep }), ROLLED_BACK)
  assert.equal(calls, 2)
  assert.deepEqual(slept, [2_000])

  assert.equal(await readCodevalancheDesktopLastInstall({ globalLike: {}, sleep }), null, "a browser without the bridge asks nothing")
})

test("only a rollback the running build came from is shown, until dismissed for that attempt", () => {
  assert.deepEqual(buildCodevalancheDesktopUpdateRollbackNoticeView(ROLLED_BACK, ""), {
    attemptId: ROLLED_BACK.attemptId,
    targetVersion: "0.2.9300",
    restoredVersion: "0.2.9245",
    bootFailed: false,
  })
  assert.equal(buildCodevalancheDesktopUpdateRollbackNoticeView(ROLLED_BACK, ROLLED_BACK.attemptId), null)
  assert.notEqual(buildCodevalancheDesktopUpdateRollbackNoticeView(ROLLED_BACK, "journal-Local.Codevalanche.Installer.1.1"), null)
  assert.equal(buildCodevalancheDesktopUpdateRollbackNoticeView({ ...ROLLED_BACK, outcome: "incomplete" }, ""), null)
  assert.equal(buildCodevalancheDesktopUpdateRollbackNoticeView({ ...ROLLED_BACK, outcome: "succeeded", restoredVersion: "" }, ""), null)
  assert.equal(buildCodevalancheDesktopUpdateRollbackNoticeView({ ...ROLLED_BACK, restoredVersion: "" }, ""), null)
  assert.equal(buildCodevalancheDesktopUpdateRollbackNoticeView(null, ""), null)
})

test("dismissing keeps the attempt in storage and announces it as a durable preference", () => {
  const entries = new Map<string, string>()
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value) },
    removeItem: (key: string) => { entries.delete(key) },
  }
  // The Studio window is an EventTarget; Node's global is not, so lend it one.
  const host = globalThis as { dispatchEvent?: (event: Event) => boolean }
  const previous = host.dispatchEvent
  const target = new EventTarget()
  const announced: unknown[] = []
  target.addEventListener(CODEVALANCHE_DURABLE_RENDERER_PREFERENCE_EVENT, (event) => { announced.push((event as CustomEvent).detail) })
  host.dispatchEvent = target.dispatchEvent.bind(target)
  try {
    assert.equal(readDismissedCodevalancheDesktopUpdateRollbackNotice(storage as never), "")
    dismissCodevalancheDesktopUpdateRollbackNotice(ROLLED_BACK.attemptId, storage as never)
    assert.equal(entries.get(CODEVALANCHE_DESKTOP_UPDATE_ROLLBACK_NOTICE_DISMISSED_KEY), ROLLED_BACK.attemptId)
    assert.equal(readDismissedCodevalancheDesktopUpdateRollbackNotice(storage as never), ROLLED_BACK.attemptId)
    assert.deepEqual(announced, [{ key: CODEVALANCHE_DESKTOP_UPDATE_ROLLBACK_NOTICE_DISMISSED_KEY, value: ROLLED_BACK.attemptId }])
  } finally {
    host.dispatchEvent = previous
  }
  const throwing = { getItem: () => { throw new Error("blocked") }, setItem: () => { throw new Error("blocked") }, removeItem() {} }
  assert.equal(readDismissedCodevalancheDesktopUpdateRollbackNotice(throwing as never), "")
  assert.doesNotThrow(() => dismissCodevalancheDesktopUpdateRollbackNotice(ROLLED_BACK.attemptId, throwing as never))
})

test("a manual recovery from this attempt is visible in the existing rollback notice", () => {
  const record = { ...ROLLED_BACK, outcome: "incomplete" as const, restoredVersion: "", reason: "manual-recovery:recovery-budget" }
  assert.equal(buildCodevalancheDesktopUpdateRollbackNoticeView(record, "")?.manualRecovery, true)
  assert.equal(buildCodevalancheDesktopUpdateRollbackNoticeView(record, record.attemptId), null)
})
