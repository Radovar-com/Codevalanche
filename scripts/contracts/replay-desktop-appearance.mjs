// Input: the three native *_appearance_emission tests, --nocapture --test-threads=1.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  desktopBadgeLimit, invokeDesktopBadge, invokeDesktopBuildInfo, invokeDesktopIconGet,
  invokeDesktopIconSet, readDesktopBootReceipt, readDesktopNotification,
} from "../../lib/desktop/codevalancheDesktopAppearanceContract.ts"

const readers = {
  app_icon_get: body => invokeDesktopIconGet(async () => body),
  app_icon_set: body => invokeDesktopIconSet(async () => body, "blue"),
  app_icon_set_badge: body => invokeDesktopBadge(() => body, desktopBadgeLimit),
  get_build_info: body => invokeDesktopBuildInfo(() => body),
  notifications_publish: readDesktopNotification,
  boot_report_milestone: readDesktopBootReceipt,
}
const expected = {
  app_icon_get: { Selected: [1] },
  app_icon_set: { Saved: [5], Denied: [3], NotApplied: [9], NotSaved: [6] },
  app_icon_set_badge: { Applied: [3], Failed: [2], Invalid: [2] },
  get_build_info: { Info: [6], Unavailable: [2] },
  notifications_publish: { Delivered: [6], Muted: [6, 6], Duplicate: [6], Failed: [4], Invalid: [2] },
  boot_report_milestone: { Accepted: [2, 2], Refused: [3, 3, 3] },
}
const prefix = "CV_APPEARANCE_SAMPLE "
let current, remaining = 0, originals = 0, mutations = 0, index = 0
for (const line of readFileSync(0, "utf8").split(/\r?\n/u)) {
  if (!line.startsWith(prefix)) continue
  const { command, case: branch, mutation, body } = JSON.parse(line.slice(prefix.length))
  const id = command + "." + branch
  assert.ok(Object.hasOwn(readers, command) && Object.hasOwn(expected[command], branch), id)
  const result = await readers[command](body)
  if (mutation === null) {
    assert.equal(remaining, 0, current)
    current = id
    const writes = expected[command][branch].shift()
    assert.ok(writes, "Repeated sample " + id)
    remaining = writes * 3
    index = 0
    const failure = body.ok === false
    assert.deepEqual(result, failure ? { ...body, kind: branch === "Unavailable" ? "unavailable" : "refused" } : body, id)
    originals++
  } else {
    assert.equal(current, id)
    assert.ok(remaining > 0)
    assert.equal(mutation, index++, id)
    assert.deepEqual(result, { ok: false, kind: "invalid" }, id + " mutation " + mutation)
    remaining--
    mutations++
  }
}
assert.equal(remaining, 0, current)
for (const [command, entries] of Object.entries(expected)) {
  for (const [branch, queue] of Object.entries(entries)) assert.equal(queue.length, 0, command + "." + branch)
}
assert.equal(originals, 21)
assert.equal(mutations, 246)
console.log(JSON.stringify({ originals, mutations }))
