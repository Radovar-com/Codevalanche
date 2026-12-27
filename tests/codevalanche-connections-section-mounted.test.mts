/**
 * Settings → Connections, MOUNTED.
 *
 * The section is what the owner actually looks at, and its defects were all of
 * the kind a source-regex test cannot see: a rejected call that left the card
 * silently stuck, a one-time code rendered as valid forever, a device list that
 * never updated after the phone paired, and a transient "starting" painted as a
 * permanent failure. So this suite renders the real component in a real browser
 * against a scriptable desktop shell and drives those exact situations.
 *
 * The copy is the REAL English bundle, not a stub: half of what went wrong was
 * copy that said the wrong thing, and a test with invented strings would have
 * agreed with any of it.
 */
import assert from "node:assert/strict"
import { createServer } from "node:http"
import test, { after } from "node:test"

import { chromium, type Page } from "@playwright/test"
import { buildCodevalancheChromiumBundle } from "./_helpers/codevalancheChromiumComponentBundle.mts"

/** A ready bridge on a real network, with an identity a phone can pin. */
const READY_STATE = {
  ok: true,
  status: "ready",
  port: 7788,
  endpoints: ["https://192.168.100.72:7788"],
  deviceCount: 0,
  lastAuditAt: null,
  transport: "lan",
  boundHost: "0.0.0.0",
  pairing: "available",
}

const PHONE = {
  deviceId: "dev_0123456789abcdef",
  name: "Owner iPhone",
  createdAt: 1_700_000_000_000,
  lastSeenAt: 1_700_000_000_000,
}

const SECOND_PHONE = {
  ...PHONE,
  deviceId: "dev_fedcba9876543210",
  name: "New phone",
}

// Browser fixture installed by the mounted bundle below.
declare global {
  var __connections: {
    phone: typeof PHONE
    readyState: typeof READY_STATE
    painted: boolean
    enableCalls: number
    disableCalls: number
    listCalls: number
    stateCalls: number
    renameCalls: { deviceId: string; name: string }[]
    approveCalls: string[]
    revokeCalls: string[]
    revokeAllCalls: number
    mount(overrides: unknown): void
    configure(next: unknown): void
    hasDeferredRead(kind: "devices" | "state", label: string): boolean
    resolveDevices(label: string, result: unknown): void
    resolveState(label: string, result: unknown): void
    remount(): void
    rerender(): void
    unmount(): void
  }
}

type ConnectionsBrowser = Awaited<ReturnType<typeof chromium.launch>>
let fileBrowserPromise: Promise<ConnectionsBrowser> | null = null

function getFileBrowser(): Promise<ConnectionsBrowser> {
  // No GPU and no shader disk cache: a browser's own GPU cache writing into the
  // profile has moved measurements in an earlier lane, and nothing here needs it.
  return fileBrowserPromise ??= chromium.launch({
    headless: true,
    args: ["--disable-gpu", "--disable-gpu-shader-disk-cache"],
  })
}

after(async () => {
  if (!fileBrowserPromise) return
  const browser = await fileBrowserPromise
  const remainingContexts = browser.contexts().length
  // Close before checking cleanup so a failed resource assertion cannot leak
  // the owned browser and interfere with another file's measured run.
  await browser.close()
  assert.equal(remainingContexts, 0, "every case must close its own context")
  assert.equal(browser.isConnected(), false, "the file-owned browser must close")
})

async function createCaseContext() {
  const browser = await getFileBrowser()
  return browser.newContext({ viewport: { width: 900, height: 900 } })
}

const PAGE_CLOCK_STEP_MS = 250

/**
 * Waits until `predicate` holds in the page, moving the page clock forward in small steps while it does not.
 * `limitMs` is page time: the same bound the plain wait had, spent without waiting for it. Timers fire in order,
 * and the page gets a real round trip between steps to render and to settle its own promises.
 */
async function untilPage(page: Page, predicate: () => boolean, limitMs: number): Promise<void> {
  for (let elapsed = 0; ; elapsed += PAGE_CLOCK_STEP_MS) {
    if (await page.evaluate(predicate)) return
    if (elapsed >= limitMs) throw new Error(`the page did not reach the expected state within ${limitMs} ms of page time: ${predicate}`)
    await page.clock.runFor(PAGE_CLOCK_STEP_MS)
  }
}

async function openSection(overrides: Record<string, unknown> = {}) {
  const context = await createCaseContext()
  try {
    const page = await context.newPage()
    // The section runs on 5 s transition / 15 s presence polls and local countdowns. The page owns a controllable clock instead of
    // waiting those delays out in wall time; `untilPage` moves it only as far as a wait needs.
    await page.clock.install()
    // A component that throws renders as an empty body, which every assertion
    // below would report as "the copy is missing" — the wrong diagnosis, and one
    // that cost a debugging cycle the first time this suite ran.
    const crashes: string[] = []
    page.on("pageerror", (error) => crashes.push(String(error)))
    await page.setContent('<div id="root" style="padding:24px;font-family:system-ui"></div>')
    await page.addScriptTag({ content: await buildBrowserBundle() })
    if (crashes.length > 0) throw new Error(`the Connections fixture failed to load:\n${crashes.join("\n")}`)
    await page.evaluate((options) => globalThis.__connections.mount(options), overrides)
    const settle = async () => {
      await page.waitForFunction(() => globalThis.__connections.painted === true)
      if (crashes.length > 0) throw new Error(`the section threw while rendering:\n${crashes.join("\n")}`)
    }
    await settle()
    return {
      context,
      page,
      crashes,
      text: () => page.evaluate(() => document.body.innerText),
      drive: (change: Record<string, unknown>) =>
        page.evaluate((next) => globalThis.__connections.configure(next), change),
    }
  } catch (error) {
    await context.close()
    throw error
  }
}

test("a desktop build without the capability explains the empty body", async (t) => {
  const { context, page, text } = await openSection({ capability: false })
  t.after(() => context.close())
  assert.match(
    await text(),
    /This version of Codevalanche has no phone connection, so no phone can be paired with this computer\./,
  )
  // On the web there is no shell at all and the section does not belong there.
  await page.evaluate(() => globalThis.__connections.mount({ shell: false }))
  assert.equal((await text()).trim(), "")
})

test("a bridge that is still starting is not painted as a failure", async (t) => {
  const { context, text } = await openSection({
    state: { ...READY_STATE, status: "starting", endpoints: [], pairing: "requires_tls" },
  })
  t.after(() => context.close())
  const rendered = await text()
  assert.match(rendered, /The phone connection is starting…/)
  assert.doesNotMatch(rendered, /Phone connection unavailable/)
  // Audit B, D15: `pairing: "requires_tls"` is what the shell reports for
  // every state that is not a running bridge, so a normal start must not
  // flash the "no device identity … reinstall" remedy.
  assert.doesNotMatch(rendered, /reinstall Codevalanche/)
  assert.doesNotMatch(rendered, /no device identity/)
})

test("a rejected call surfaces an error and offers a way to retry", async (t) => {
  const { context, text, drive, page } = await openSection({ rejectGetState: true })
  t.after(() => context.close())
  // The defect: an unhandled rejection left the card blank and inert.
  const rendered = await text()
  assert.match(rendered, /Phone connection unavailable/)
  assert.match(rendered, /Refresh/)

  // And the retry actually recovers, rather than being decoration.
  await drive({ rejectGetState: false, state: READY_STATE })
  await page.getByRole("button", { name: "Refresh" }).click()
  await page.waitForFunction(() => !document.body.innerText.includes("Phone connection unavailable"))
  assert.match(await text(), /Phones reach this computer at https:\/\/192\.168\.100\.72:7788/)
})

test("a bridge state that cannot be read is an error on a shell with the access switch, never 'access off'", async (t) => {
  const { context, text, drive, page } = await openSection({ accessCommands: true, rejectGetState: true })
  t.after(() => context.close())
  await page.waitForFunction(() => globalThis.__connections.stateCalls > 0)
  await page.waitForFunction(() => document.body.innerText.includes("Phone connection unavailable")
    || document.body.innerText.includes("Phone access is off"))
  const failed = await text()
  assert.match(failed, /Phone connection unavailable/)
  // The bridge may well be listening: turning it off stays possible.
  assert.equal(await page.getByRole("button", { name: "Connect your phone" }).count(), 0)
  assert.equal(await page.getByRole("button", { name: "Turn off access" }).count(), 1)

  // A read that says OFF is still plainly off.
  await drive({ rejectGetState: false, state: { ...READY_STATE, status: "disabled", accessEnabled: false } })
  await page.getByRole("button", { name: "Refresh" }).click()
  await page.getByRole("button", { name: "Connect your phone" }).waitFor({ timeout: 5_000 })
  assert.doesNotMatch(await text(), /Phone connection unavailable/)
})

test("renderer copy never prints a host filesystem error detail", async (t) => {
  const marker = "PRIVATE_KEY_PATH_MUST_NOT_RENDER"
  const { context, text } = await openSection({
    state: {
      ...READY_STATE,
      ok: false,
      status: "error",
      endpoints: [],
      pairing: "requires_tls",
      error: "unknown",
      errorDetail: `ENOENT: open C:\\owned\\${marker}\\private-key.pem`,
    },
  })
  t.after(() => context.close())
  assert.doesNotMatch(await text(), new RegExp(marker))
})

test("a ready bridge shows the address a phone reaches, and warns when nothing can", async (t) => {
  const { context, text, drive, page } = await openSection({ state: READY_STATE })
  t.after(() => context.close())
  assert.match(await text(), /Phones reach this computer at https:\/\/192\.168\.100\.72:7788/)

  // Loopback is the case where the button would have promised something the
  // bridge cannot deliver.
  await drive({ state: { ...READY_STATE, boundHost: "127.0.0.1", endpoints: [] } })
  await page.evaluate(() => globalThis.__connections.remount())
  await page.waitForFunction(() => document.body.innerText.includes("Only this computer can reach the phone connection"))
  assert.match(
    await text(),
    /Only this computer can reach the phone connection right now, so no phone can connect\./,
  )
})

test("the card says 'any network' only while the host reports the encrypted relay connected", async (t) => {
  const { context, text, drive, page } = await openSection({ state: READY_STATE })
  t.after(() => context.close())
  assert.match(await text(), /same local network as this computer/)
  assert.doesNotMatch(await text(), /from any network/)
  await drive({ state: { ...READY_STATE, transport: "lan_relay" } })
  await page.evaluate(() => globalThis.__connections.remount())
  await page.waitForFunction(() => document.body.innerText.includes("from any network"))
  assert.match(await text(), /Your phone can reach this computer from any network\./)
  assert.doesNotMatch(await text(), /same local network as this computer/)
})

test("a listing failure is reported instead of rendering as no devices", async (t) => {
  const { context, text } = await openSection({
    state: READY_STATE,
    devicesResult: { ok: false, error: "registry_unreadable" },
  })
  t.after(() => context.close())
  // Audit B, D14: the failure is still reported instead of an empty list, now
  // as the sentence for the code rather than the code itself.
  const rendered = await text()
  assert.match(rendered, /The list of paired phones could not be read\./)
  assert.doesNotMatch(rendered, /registry_unreadable/)
})

test("a paired phone is listed and counted in the summary", async (t) => {
  const { context, text } = await openSection({
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [PHONE] },
  })
  t.after(() => context.close())
  const rendered = await text()
  assert.match(rendered, /Owner iPhone/)
  assert.match(rendered, /1 paired device/)
  // The separator defect: "Last seen" ran straight into the timestamp.
  assert.match(rendered, /Last seen 2 minutes ago/)
})

test("F-01: retained Connections observes an active phone, its silence and return without remount", async t => {
  const { context, page, text, drive } = await openSection({ accessCommands: true, state: { ...READY_STATE, accessEnabled: true, deviceCount: 1 }, freshPhone: true, devicesResult: { ok: true, devices: [{ ...PHONE, lastSeenAt: Date.now() }] } })
  t.after(() => context.close())
  await untilPage(page, () => /Connected now/.test(document.body.innerText), 10_000)
  await page.clock.runFor(120_000)
  await page.evaluate(() => globalThis.__connections.rerender())
  assert.match(await text(), /Connected now/, "a fresh authority timestamp must reach the retained card")
  assert.ok(await page.evaluate(() => globalThis.__connections.listCalls) > 1)
  await page.evaluate(() => globalThis.__connections.configure({ freshPhone: false, devicesResult: { ok: true, devices: [{ ...globalThis.__connections.phone, lastSeenAt: Date.now() }] } }))
  await page.clock.runFor(105_000)
  await untilPage(page, () => !/Connected now/.test(document.body.innerText), 15_000)
  await drive({ freshPhone: true })
  await untilPage(page, () => /Connected now/.test(document.body.innerText), 15_000)
  const calls = await page.evaluate(() => { globalThis.__connections.unmount(); return globalThis.__connections.listCalls })
  await page.clock.runFor(60_000)
  assert.equal(await page.evaluate(() => globalThis.__connections.listCalls), calls, "unmount retires presence observation")
})

test("F-01: hidden ready presence pauses, visibility wakes it, and access off starts no list polling", async t => {
  const { context, page, drive } = await openSection({ accessCommands: true, state: { ...READY_STATE, accessEnabled: true, deviceCount: 1 }, freshPhone: true, devicesResult: { ok: true, devices: [PHONE] } })
  t.after(() => context.close())
  await untilPage(page, () => /Connected now/.test(document.body.innerText), 10_000)
  const initial = await page.evaluate(() => globalThis.__connections.listCalls)
  await page.evaluate(() => { Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" }); document.dispatchEvent(new Event("visibilitychange")) })
  await page.clock.runFor(120_000)
  assert.equal(await page.evaluate(() => globalThis.__connections.listCalls), initial)
  await page.evaluate(() => { Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" }); document.dispatchEvent(new Event("visibilitychange")) })
  await untilPage(page, () => globalThis.__connections.listCalls > 1, 1000)
  const beforeOff = await page.evaluate(() => globalThis.__connections.listCalls)
  await drive({ state: { ...READY_STATE, status: "disabled", accessEnabled: false } })
  await page.clock.runFor(15_000)
  await untilPage(page, () => !document.body.innerText.includes("Turn off access"), 1000)
  assert.equal(await page.evaluate(() => globalThis.__connections.listCalls), beforeOff, "learning access is off must not open an offline host to list devices")
  const stateReads = await page.evaluate(() => globalThis.__connections.stateCalls)
  await page.clock.runFor(60_000)
  assert.equal(await page.evaluate(() => globalThis.__connections.stateCalls), stateReads)
})

test("F-01: a held ready observation is coalesced while the existing generation guards remain active", async t => {
  const { context, page, drive } = await openSection({ accessCommands: true, state: { ...READY_STATE, accessEnabled: true, deviceCount: 1 }, freshPhone: true, devicesResult: { ok: true, devices: [PHONE] } })
  t.after(() => context.close())
  await untilPage(page, () => /Connected now/.test(document.body.innerText), 10_000)
  await drive({ devicesQueue: [{ defer: "ready-held" }] })
  await page.clock.runFor(15_000)
  const pendingCalls = await page.evaluate(() => globalThis.__connections.listCalls)
  await page.clock.runFor(60_000)
  assert.equal(await page.evaluate(() => globalThis.__connections.listCalls), pendingCalls, "ready polls do not overlap a held observation")
  await page.evaluate(() => globalThis.__connections.resolveDevices("ready-held", { ok: true, devices: [{ ...globalThis.__connections.phone, lastSeenAt: Date.now() }] }))
  await untilPage(page, () => /Connected now/.test(document.body.innerText), 1000)
})

test("each paired phone carries the icon its name vouches for, and a plain phone otherwise", async (t) => {
  // Owner 12 Oct. Without a platform field the name is the only hint: Android
  // and iPhone/iOS decide, anything else is the plain phone.
  const devices = [
    { ...PHONE, deviceId: "dev_a000000000000001", name: "Android · Pixel 8" },
    { ...PHONE, deviceId: "dev_a000000000000002", name: "Owner iPhone" },
    { ...PHONE, deviceId: "dev_a000000000000003", name: "New phone" },
  ]
  const { context, page } = await openSection({
    state: { ...READY_STATE, deviceCount: devices.length },
    devicesResult: { ok: true, devices },
  })
  t.after(() => context.close())
  await page.waitForFunction(() => document.body.innerText.includes("New phone"))
  const icons = await page.evaluate(() => [...document.querySelectorAll("svg[data-device-platform]")].map((icon) => ({
    platform: icon.getAttribute("data-device-platform"),
    hidden: icon.getAttribute("aria-hidden"),
    name: icon.nextElementSibling?.querySelector("div")?.textContent?.trim() ?? "",
  })))
  assert.deepEqual(icons, [
    { platform: "android", hidden: "true", name: "Android · Pixel 8" },
    { platform: "ios", hidden: "true", name: "Owner iPhone" },
    { platform: "unknown", hidden: "true", name: "New phone" },
  ])
})

test("a paired phone's real platform decides its icon, over a name that says nothing or the opposite", async (t) => {
  // Owner 12 Oct: the bridge now lists the platform it learned from the
  // phone's own client or push registration; the name is only the fallback.
  const devices = [
    { ...PHONE, deviceId: "dev_b000000000000001", name: "New phone", platform: "android" },
    { ...PHONE, deviceId: "dev_b000000000000002", name: "Owner iPhone", platform: "android" },
    { ...PHONE, deviceId: "dev_b000000000000003", name: "Galaxy", platform: "ios" },
    { ...PHONE, deviceId: "dev_b000000000000004", name: "Owner iPhone (old)" },
  ]
  const { context, page } = await openSection({
    state: { ...READY_STATE, deviceCount: devices.length },
    devicesResult: { ok: true, devices },
  })
  t.after(() => context.close())
  await page.waitForFunction(() => document.body.innerText.includes("Owner iPhone (old)"))
  const icons = await page.evaluate(() => [...document.querySelectorAll("svg[data-device-platform]")].map((icon) => ({
    platform: icon.getAttribute("data-device-platform"),
    name: icon.nextElementSibling?.querySelector("div")?.textContent?.trim() ?? "",
  })))
  assert.deepEqual(icons, [
    { platform: "android", name: "New phone" },
    { platform: "android", name: "Owner iPhone" },
    { platform: "ios", name: "Galaxy" },
    { platform: "ios", name: "Owner iPhone (old)" },
  ])
})

// ── Devices screen (17 Dec 2026) ─────────────────────────────────────────────

test("Devices: each row shows a green dot when heard from just now, a grey one otherwise, and never a raw id", async (t) => {
  const { context, page, text } = await openSection({
    state: { ...READY_STATE, deviceCount: 2 },
    devicesResult: { ok: true, devices: [{ ...PHONE, lastSeenAt: Date.now() }, { ...SECOND_PHONE, lastSeenAt: 1_700_000_000_000 }] },
  })
  t.after(() => context.close())
  await page.waitForFunction(() => document.body.innerText.includes("New phone"))
  const presence = await page.evaluate(() => [...document.querySelectorAll("[data-testid=codevalanche-mobile-bridge-device-row]")].map((row) => ({
    presence: row.querySelector("[data-presence]")?.getAttribute("data-presence"),
    tone: row.querySelector("[data-slot=status-pill]")?.getAttribute("data-tone"),
  })))
  assert.deepEqual(presence, [{ presence: "online", tone: "success" }, { presence: "offline", tone: "neutral" }])
  const rendered = await text()
  assert.match(rendered, /Connected now/)
  assert.match(rendered, /Last seen 2 minutes ago/)
  assert.doesNotMatch(rendered, /dev_[0-9a-f]{16}/, "a raw device id reached the screen")
})

test("Devices: rows are flat divided rows like Web remote, not cards inside the card, and keep a stable header height", async (t) => {
  const { context, page } = await openSection({
    state: { ...READY_STATE, deviceCount: 2 },
    devicesResult: { ok: true, devices: [{ ...PHONE, lastSeenAt: Date.now() }, { ...SECOND_PHONE, lastSeenAt: 1_700_000_000_000 }] },
  })
  t.after(() => context.close())
  await page.waitForFunction(() => document.body.innerText.includes("New phone"))
  const shape = await page.evaluate(() => {
    const rows = [...document.querySelectorAll("[data-testid=codevalanche-mobile-bridge-device-row]")]
    const list = document.querySelector("[data-testid=codevalanche-mobile-bridge-devices]")
    return { rows: rows.map((row) => row.className), header: list?.firstElementChild?.className ?? "" }
  })
  for (const className of shape.rows) {
    assert.match(className, /\bborder-b\b/, "rows are divided by a hairline like Web remote")
    assert.match(className, /\blast:border-0\b/, "the last row has no hairline under it")
    assert.doesNotMatch(className, /rounded|bg-\[/, "a row is not a card inside the card")
  }
  assert.match(shape.header, /\bmin-h-8\b/, "the header keeps the height of its button so it does not jump when the button hides")
})

test("Devices: a paired browser is drawn and named as a browser", async (t) => {
  const { context, page, text } = await openSection({
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [{ ...PHONE, name: "Chrome on Windows", deviceKind: "browser" }] },
  })
  t.after(() => context.close())
  await page.waitForFunction(() => document.body.innerText.includes("Chrome on Windows"))
  assert.equal(await page.evaluate(() => document.querySelector("svg[data-device-platform]")?.getAttribute("data-device-platform")), "browser")
  assert.match(await text(), /Browser/)
})

test("Devices: a device is renamed in place and the list shows the saved name", async (t) => {
  const { context, page } = await openSection({
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [PHONE] },
  })
  t.after(() => context.close())
  await page.getByRole("button", { name: "Rename" }).click()
  const field = page.getByRole("textbox", { name: "Device name" })
  await field.fill("  Kitchen iPhone  ")
  await page.getByRole("button", { name: "Save" }).click()
  await untilPage(page, () => document.body.innerText.includes("Kitchen iPhone") && !document.querySelector("input"), 2_000)
  assert.deepEqual(await page.evaluate(() => globalThis.__connections.renameCalls), [{ deviceId: PHONE.deviceId, name: "Kitchen iPhone" }])
})

test("Devices: a name the bridge would refuse is explained before anything is sent", async (t) => {
  const { context, page, text } = await openSection({
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [PHONE] },
  })
  t.after(() => context.close())
  await page.getByRole("button", { name: "Rename" }).click()
  await page.getByRole("textbox", { name: "Device name" }).fill("   ")
  await page.getByRole("button", { name: "Save" }).click()
  await page.waitForFunction(() => document.querySelector("[role=alert]") !== null)
  assert.match(await text(), /Use a name of 1 to 64 characters, on one line\./)
  assert.deepEqual(await page.evaluate(() => globalThis.__connections.renameCalls), [])
})

test("Devices: a rename the bridge refuses keeps the field open with the plain reason", async (t) => {
  const { context, page, text } = await openSection({
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [PHONE] },
    renameResult: { ok: false, error: "device_registry_rename_failed" },
  })
  t.after(() => context.close())
  await page.getByRole("button", { name: "Rename" }).click()
  await page.getByRole("textbox", { name: "Device name" }).fill("Kitchen iPhone")
  await page.getByRole("button", { name: "Save" }).click()
  await page.waitForFunction(() => document.querySelector("[role=alert]") !== null)
  const rendered = await text()
  assert.match(rendered, /The new name could not be saved\. Try again\./)
  assert.doesNotMatch(rendered, /device_registry_rename_failed/)
  assert.equal(await page.getByRole("textbox", { name: "Device name" }).count(), 1)
})

test("Devices: Revoke all others removes every paired device in one call, and is offered only for two or more", async (t) => {
  const single = await openSection({ state: { ...READY_STATE, deviceCount: 1 }, devicesResult: { ok: true, devices: [PHONE] } })
  t.after(() => single.context.close())
  await single.page.waitForFunction(() => document.body.innerText.includes("Owner iPhone"))
  assert.equal(await single.page.getByRole("button", { name: "Revoke all others" }).count(), 0)

  const { context, page } = await openSection({
    state: { ...READY_STATE, deviceCount: 2 },
    devicesResult: { ok: true, devices: [PHONE, SECOND_PHONE] },
  })
  t.after(() => context.close())
  await page.getByRole("button", { name: "Revoke all others" }).click()
  await untilPage(page, () => document.querySelectorAll("[data-testid=codevalanche-mobile-bridge-device-row]").length === 0, 2_000)
  assert.equal(await page.evaluate(() => globalThis.__connections.revokeAllCalls), 1)
})

test("Devices: an older shell without rename or revoke-all hides both instead of offering them", async (t) => {
  const { context, page } = await openSection({
    olderShellWithoutDeviceManagement: true,
    state: { ...READY_STATE, deviceCount: 2 },
    devicesResult: { ok: true, devices: [PHONE, SECOND_PHONE] },
  })
  t.after(() => context.close())
  await page.waitForFunction(() => document.body.innerText.includes("New phone"))
  assert.equal(await page.getByRole("button", { name: "Rename" }).count(), 0)
  assert.equal(await page.getByRole("button", { name: "Revoke all others" }).count(), 0)
  assert.equal(await page.getByRole("button", { name: "Revoke access" }).count(), 2)
})

const WAITING_PC = {
  deviceId: "dev_1111222233334444",
  name: "Office PC",
  createdAt: 1_700_000_000_000,
  lastSeenAt: 1_700_000_000_000,
  deviceKind: "pc",
  approval: "pending",
  matchNumber: "0427",
}

test("Devices: a PC waiting for approval shows the match number with Allow and Refuse, and no id", async (t) => {
  const { context, page, text } = await openSection({
    state: { ...READY_STATE, deviceCount: 2 },
    devicesResult: { ok: true, devices: [PHONE, WAITING_PC] },
  })
  t.after(() => context.close())
  await page.waitForFunction(() => document.body.innerText.includes("Office PC"))
  const row = page.locator("[data-approval=pending]")
  assert.equal(await row.count(), 1)
  const rowText = await row.innerText()
  assert.match(rowText, /Waiting for approval/)
  assert.match(rowText, /0427/)
  assert.match(rowText, /Allow only if Office PC shows the same number\./)
  assert.match(rowText, /Computer/)
  assert.equal(await row.locator("svg[data-device-platform]").getAttribute("data-device-platform"), "pc")
  assert.equal(await row.getByRole("button", { name: "Allow" }).count(), 1)
  assert.equal(await row.getByRole("button", { name: "Refuse" }).count(), 1)
  // A waiting PC cannot be renamed or revoked as if it were paired.
  assert.equal(await row.getByRole("button", { name: "Rename" }).count(), 0)
  assert.equal(await row.getByRole("button", { name: "Revoke access" }).count(), 0)
  assert.doesNotMatch(await text(), /dev_1111222233334444|pending/)
})

test("Devices: Allow lets the PC in and the row becomes an ordinary device", async (t) => {
  const { context, page } = await openSection({
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [WAITING_PC] },
  })
  t.after(() => context.close())
  await page.getByRole("button", { name: "Allow" }).click()
  await untilPage(page, () => document.querySelector("[data-approval=pending]") === null && document.body.innerText.includes("Office PC"), 2_000)
  assert.deepEqual(await page.evaluate(() => globalThis.__connections.approveCalls), [WAITING_PC.deviceId])
  assert.equal(await page.getByRole("button", { name: "Revoke access" }).count(), 1)
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /0427/)
})

test("Devices: Refuse removes the waiting PC through the revoke path", async (t) => {
  const { context, page } = await openSection({
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [WAITING_PC] },
    removeOnRevoke: true,
  })
  t.after(() => context.close())
  await page.getByRole("button", { name: "Refuse" }).click()
  await untilPage(page, () => document.querySelectorAll("[data-testid=codevalanche-mobile-bridge-device-row]").length === 0, 2_000)
  assert.deepEqual(await page.evaluate(() => globalThis.__connections.revokeCalls), [WAITING_PC.deviceId])
  assert.deepEqual(await page.evaluate(() => globalThis.__connections.approveCalls), [])
})

test("Devices: an Allow the bridge refuses is said in plain words and the PC keeps waiting", async (t) => {
  const { context, page, text } = await openSection({
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [WAITING_PC] },
    approveResult: { ok: false, error: "device_registry_approve_failed" },
  })
  t.after(() => context.close())
  await page.getByRole("button", { name: "Allow" }).click()
  await untilPage(page, () => document.body.innerText.includes("Couldn't allow this computer"), 2_000)
  assert.doesNotMatch(await text(), /device_registry_approve_failed/)
  assert.equal(await page.locator("[data-approval=pending]").count(), 1)
})

test("Devices: an older shell without approval hides Allow but still offers Refuse", async (t) => {
  const { context, page } = await openSection({
    olderShellWithoutPcs: true,
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [WAITING_PC] },
  })
  t.after(() => context.close())
  await page.waitForFunction(() => document.body.innerText.includes("Office PC"))
  assert.equal(await page.getByRole("button", { name: "Allow" }).count(), 0)
  assert.equal(await page.getByRole("button", { name: "Refuse" }).count(), 1)
})

test("the one-time code counts down and stops being offered when it expires", async (t) => {
  const { context, page, text } = await openSection({ state: READY_STATE, pairingTtlMs: 3_000 })
  t.after(() => context.close())
  await page.getByRole("button", { name: "Add device" }).click()
  await page.waitForFunction(() => document.body.innerText.includes("Expires in"))
  const open = await text()
  assert.match(open, /482913/, "the six-digit code is not on screen")
  assert.match(open, /Expires in 0:0[0-3]/)
  const readsBeforeExpiry = await page.evaluate(() => ({
    state: globalThis.__connections.stateCalls,
    devices: globalThis.__connections.listCalls,
  }))

  // The defect: the card stayed on screen as if the code were still valid.
  // Its local three-second deadline precedes the next five-second I/O poll.
  await untilPage(page, () => document.body.innerText.includes("That code expired"), 4_000)
  const expired = await text()
  assert.doesNotMatch(expired, /482913/, "an expired code is still being shown")
  assert.match(expired, /That code expired\. Generate a new one\./)
  assert.deepEqual(await page.evaluate(() => ({
    state: globalThis.__connections.stateCalls,
    devices: globalThis.__connections.listCalls,
  })), readsBeforeExpiry, "pairing countdown ticks and expiry must make no host requests")
})

test("the card closes by itself once a phone has spent the code", async (t) => {
  const { context, page, text, drive } = await openSection({ state: READY_STATE })
  t.after(() => context.close())
  await page.getByRole("button", { name: "Add device" }).click()
  await page.waitForFunction(() => document.body.innerText.includes("Expires in"))

  // The phone pairs. Nothing on the desktop is clicked: this is exactly the
  // moment the old section stayed stale until the operator poked it.
  await drive({
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [PHONE] },
  })
  await untilPage(page, () => document.body.innerText.includes("Owner iPhone"), 15_000)
  const rendered = await text()
  assert.doesNotMatch(rendered, /482913/, "the spent code is still on screen")
  assert.match(rendered, /1 paired device/)
})

test("opening pairing snapshots a fresh device list before a delayed initial list can land", async (t) => {
  const { context, page, text } = await openSection({
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [PHONE] },
    devicesQueue: [
      { defer: "initial" },
      { result: { ok: true, devices: [PHONE] } },
    ],
  })
  t.after(() => context.close())

  await page.getByRole("button", { name: "Add device" }).click()
  await page.waitForFunction(() => document.body.innerText.includes("482913"))
  await page.evaluate(() => globalThis.__connections.resolveDevices(
    "initial",
    { ok: true, devices: [globalThis.__connections.phone] },
  ))
  await page.waitForTimeout(100)

  assert.match(await text(), /482913/, "a pre-existing phone was mistaken for the new pairing")
})

test("an older overlapping refresh cannot overwrite the device arrival from a newer refresh", async (t) => {
  const { context, page, text, drive } = await openSection({
    accessCommands: true,
    temporaryActivationTtlMs: 8_000,
    state: { ...READY_STATE, accessEnabled: true, deviceCount: 1 },
    devicesResult: { ok: true, devices: [PHONE] },
  })
  t.after(() => context.close())
  await page.getByText("Owner iPhone", { exact: true }).waitFor()
  const listCalls = () => page.evaluate(() => globalThis.__connections.listCalls)
  const before = await listCalls()
  await drive({
    devicesQueue: [
      { result: { ok: true, devices: [PHONE] } },
      { defer: "older-refresh" },
      { result: { ok: true, devices: [PHONE, SECOND_PHONE] } },
    ],
  })
  await page.getByRole("button", { name: "Add device" }).click()
  await untilPage(page, () => globalThis.__connections.hasDeferredRead("devices", "older-refresh"), 2_000)
  assert.equal(await listCalls(), before + 2, "the pairing snapshot completes before the first poll waits")
  assert.match(await text(), /482913/)

  await page.clock.runFor(5_000)
  assert.equal(await listCalls(), before + 2, "the next pairing poll waits for the held one")
  // At trial expiry a separate authority read can supersede the held pairing poll.
  await drive({ state: { ...READY_STATE, accessEnabled: true, deviceCount: 2 } })
  await untilPage(page, () => document.body.innerText.includes("New phone"), 5_000)
  assert.equal(await listCalls(), before + 3, "the authority refresh published the new device")
  assert.ok(await page.evaluate(() => globalThis.__connections.hasDeferredRead("devices", "older-refresh")))
  assert.doesNotMatch(await text(), /482913/, "the newer response spent the pairing code")
  await page.evaluate(async () => {
    globalThis.__connections.resolveDevices("older-refresh", { ok: true, devices: [globalThis.__connections.phone] })
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })

  const rendered = await text()
  assert.match(rendered, /New phone/, "an older list response replaced newer device state")
  assert.doesNotMatch(rendered, /482913/, "the spent pairing code remained open")
})

test("pairing polls may supersede data generations but never strand the operation busy", async (t) => {
  const { context, page, text, drive } = await openSection({
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [PHONE] },
  })
  t.after(() => context.close())
  await page.getByText("Owner iPhone", { exact: true }).waitFor()
  await drive({
    state: { ...READY_STATE, deviceCount: 2 },
    getStateQueue: [
      { defer: "pairing-operation-state" },
      { result: { ...READY_STATE, deviceCount: 2 } },
    ],
    devicesQueue: [
      { result: { ok: true, devices: [PHONE] } },
      { defer: "pairing-observation" },
    ],
  })

  const add = page.getByRole("button", { name: "Add device" })
  await add.click()
  await untilPage(page, () => globalThis.__connections.hasDeferredRead("devices", "pairing-observation"), 2_000)
  assert.match(await text(), /482913/)
  assert.ok(await page.evaluate(() => globalThis.__connections.hasDeferredRead("state", "pairing-operation-state")))
  const working = page.getByRole("button", { name: "Working…", exact: true })
  assert.equal(await working.isDisabled(), true)
  await page.evaluate(devices => globalThis.__connections.resolveDevices("pairing-observation", { ok: true, devices }), [PHONE, SECOND_PHONE])
  await untilPage(page, () => document.body.innerText.includes("New phone"), 8_000)
  assert.equal(await working.isDisabled(), true, "newer observation cannot release the original operation's busy state")
  assert.ok(await page.evaluate(() => globalThis.__connections.hasDeferredRead("state", "pairing-operation-state")))
  await page.evaluate(() => globalThis.__connections.resolveState(
    "pairing-operation-state",
    globalThis.__connections.readyState,
  ))
  await add.waitFor()
  assert.equal(await add.isEnabled(), true, "the owning operation releases busy when its reply settles")
  assert.match(await text(), /New phone/, "the late operation response overwrote newer poll data")
})

/**
 * THE TRIAL BELONGS TO THE AUTHORITY. The card shows the deadline and ends
 * nothing.
 *
 * It used to own the lifetime: `temporaryActivationRef` plus an effect on the
 * pairing countdown called `disable`. Closing Settings unmounted all three, so an
 * activation nobody used stayed on — listener and persisted decision both. The
 * deadline is the authority's now, published as `accessActivation`, and the two
 * assertions that matter are that the countdown is rendered from it and that the
 * renderer never calls `disable` when it passes.
 */
test("a trial activation is shown from the authority's deadline and never ended by the card", async (t) => {
  const { context, page, text, drive } = await openSection({
    accessCommands: true,
    temporaryActivationTtlMs: 2_000,
    state: {
      ...READY_STATE,
      accessEnabled: true,
    },
  })
  t.after(() => context.close())

  // The first countdown value lands in the tick after the paint, so wait for it
  // rather than reading the frame that mounted.
  await untilPage(page, () => /Trial access/.test(document.body.innerText), 10_000)
  assert.match(await text(), /Trial access — turns itself off in 0:0[012]\b/)

  // The deadline passes. The authority is what turns access off; this card may
  // only read what it decided.
  await drive({
    state: {
      ...READY_STATE,
      status: "disabled",
      endpoints: [],
      pairing: "requires_tls",
      accessEnabled: false,
      accessActivation: { temporary: false, expiresAt: null },
    },
  })
  await untilPage(page, () => !/Trial access/.test(document.body.innerText), 10_000)
  assert.equal(
    await page.evaluate(() => globalThis.__connections.disableCalls),
    0,
    "the renderer turned remote access off itself instead of reflecting the authority",
  )
  const rendered = await text()
  assert.doesNotMatch(rendered, /Trial access/)
  assert.match(rendered, /Connect your phone/)
})

test("the trial countdown reads the authority once at expiry, even if its deadline remains in the reply", async (t) => {
  const { context, page, text } = await openSection({
    accessCommands: true,
    temporaryActivationTtlMs: 4_000,
    state: {
      ...READY_STATE,
      accessEnabled: true,
    },
  })
  t.after(() => context.close())
  await untilPage(page, () => /Trial access/.test(document.body.innerText), 2_000)
  const calls = () => page.evaluate(() => ({
    state: globalThis.__connections.stateCalls,
    devices: globalThis.__connections.listCalls,
    disables: globalThis.__connections.disableCalls,
  }))
  const before = await calls()
  await page.clock.runFor(2_000)
  assert.match(await text(), /Trial access/)
  assert.deepEqual(await calls(), before, "local countdown ticks must not poll the host")

  // Keep returning the old deadline: an authority response that has not yet
  // settled must not turn the countdown into a one-second retry loop.
  await page.clock.runFor(3_000)
  const expired = await calls()
  assert.deepEqual(expired, { state: before.state + 1, devices: before.devices + 1, disables: 0 })
  assert.doesNotMatch(await text(), /Trial access/)
  await page.clock.runFor(5_000)
  assert.deepEqual(await calls(), expired, "the expired deadline may request one refresh only")

  await page.evaluate(() => globalThis.__connections.unmount())
  await page.clock.runFor(30_000)
  assert.deepEqual(await calls(), expired, "closing Settings must release its clocks and presence observer")
})

/**
 * A DURABLE DECISION WITH NOTHING PAIRED IS NOT A TRIAL. An owner who revoked
 * their last phone keeps their access, and must not be shown a countdown.
 */
test("access on with no paired device is not painted as a trial unless the authority says so", async (t) => {
  const { context, text, page } = await openSection({
    accessCommands: true,
    state: {
      ...READY_STATE,
      accessEnabled: true,
      accessActivation: { temporary: false, expiresAt: null },
    },
  })
  t.after(() => context.close())
  // Settled, not merely early: the card has painted its ready state and a second
  // second has gone by, which is when a countdown would have appeared.
  await untilPage(page, () => /Ready and waiting/.test(document.body.innerText), 10_000)
  await page.clock.runFor(1_200)
  assert.doesNotMatch(await text(), /Trial access/)
})

test("the whole card holds together: address, code, QR and a paired phone", async (t) => {
  const { context, page, text } = await openSection({
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [PHONE] },
  })
  t.after(() => context.close())
  await page.getByRole("button", { name: "Add device" }).click()
  await page.waitForFunction(() => document.body.innerText.includes("Expires in"))
  await page.waitForFunction(() => Boolean(document.querySelector("img")))

  const rendered = await text()
  for (const expected of [
    "Devices that can control this PC",
    "Phones reach this computer at https://192.168.100.72:7788",
    "482913",
    "Expires in",
    "Owner iPhone",
    "1 paired device",
  ]) {
    assert.ok(rendered.includes(expected), `the card is missing "${expected}"\n${rendered}`)
  }

  // An operator-facing screenshot, on request. The suite proves the behaviour
  // either way; this is for a human who wants to look at it.
  const target = process.env.CODEVALANCHE_CONNECTIONS_SCREENSHOT
  if (target) await page.screenshot({ path: target, fullPage: true })
})

test("#91: a paired phone is a full remote — no writes switch and no rights chips on the card", async (t) => {
  const { context, page, text } = await openSection({
    state: { ...READY_STATE, deviceCount: 1 },
    devicesResult: { ok: true, devices: [PHONE] },
  })
  t.after(() => context.close())
  const rendered = await text()
  assert.match(rendered, /Authorized device access/)
  assert.match(rendered, /Owner iPhone/)
  assert.doesNotMatch(rendered, /Read-only device access/)
  assert.equal(await page.getByRole("switch").count(), 0, "the writes switch is retired (owner, 11 Oct 2026)")
  assert.equal(await page.locator("[aria-pressed]").count(), 0, "the per-device rights chips are retired")
  assert.equal(await page.getByRole("button", { name: "Revoke access" }).count(), 1, "unpairing is how a phone is stopped")
})

test("fresh contexts isolate cookies, storage, globals, clocks and routes in the file-owned browser", async () => {
  const browser = await getFileBrowser()
  const contexts: Array<Awaited<ReturnType<ConnectionsBrowser["newContext"]>>> = []
  const closed = new Set<Awaited<ReturnType<ConnectionsBrowser["newContext"]>>>()
  const server = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" })
    response.end(`server:${request.url}`)
  })
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
    const address = server.address()
    assert.ok(address && typeof address === "object")
    const origin = `http://127.0.0.1:${address.port}`
    const contextA = await createCaseContext()
    contexts.push(contextA)
    contextA.once("close", () => closed.add(contextA))
    const pageA = await contextA.newPage()
    await contextA.route(`${origin}/context-route`, (route) => route.fulfill({ body: "context-A route marker", contentType: "text/html" }))
    await pageA.route(`${origin}/page-route`, (route) => route.fulfill({ body: "page-A route marker", contentType: "text/html" }))
    await pageA.goto(`${origin}/context-route`)
    assert.equal(await pageA.locator("body").innerText(), "context-A route marker", "the context route must be positively seeded")
    await pageA.goto(`${origin}/page-route`)
    assert.equal(await pageA.locator("body").innerText(), "page-A route marker", "the page route must be positively seeded")
    await contextA.addCookies([{ name: "connections-isolation", value: "context-A", url: origin }])
    await pageA.evaluate(() => {
      localStorage.setItem("connections-isolation", "context-A")
      Object.assign(globalThis, { __connectionsIsolation: "context-A" })
    })
    assert.ok((await contextA.cookies()).some((cookie) => cookie.name === "connections-isolation" && cookie.value === "context-A"))
    assert.equal(await pageA.evaluate(() => localStorage.getItem("connections-isolation")), "context-A")
    assert.equal(await pageA.evaluate(() => (globalThis as unknown as { __connectionsIsolation: string }).__connectionsIsolation), "context-A")
    const fakeTime = new Date("2000-01-01T00:00:00.000Z")
    await pageA.clock.setFixedTime(fakeTime)
    assert.equal(await pageA.evaluate(() => Date.now()), fakeTime.getTime(), "the A clock must actually be overridden")

    const contextB = await createCaseContext()
    contexts.push(contextB)
    contextB.once("close", () => closed.add(contextB))
    assert.equal(contextB.pages().length, 0)
    assert.deepEqual(await contextB.storageState(), { cookies: [], origins: [] })
    const pageB = await contextB.newPage()
    await pageB.goto(`${origin}/context-route`)
    assert.equal(await pageB.locator("body").innerText(), "server:/context-route", "B must reach the actual server, with no inherited context route")
    await pageB.goto(`${origin}/page-route`)
    assert.equal(await pageB.locator("body").innerText(), "server:/page-route", "B must reach the actual server, with no inherited page route")
    assert.deepEqual(await contextB.cookies(), [])
    assert.deepEqual(await pageB.evaluate(() => ({
      storage: localStorage.getItem("connections-isolation"),
      pageGlobal: typeof (globalThis as unknown as { __connectionsIsolation?: string }).__connectionsIsolation,
      overrides: typeof (globalThis as unknown as { __connections?: unknown }).__connections,
    })), { storage: null, pageGlobal: "undefined", overrides: "undefined" })
    const beforeTick = await pageB.evaluate(() => Date.now())
    assert.ok(beforeTick > fakeTime.getTime() + 365 * 24 * 60 * 60 * 1000, "B must not inherit A's frozen clock")
    await pageB.waitForFunction((previous) => Date.now() > previous, beforeTick, { timeout: 1_000 })
    assert.ok(await pageB.evaluate(() => Date.now()) > beforeTick, "B keeps an advancing real clock")
  } finally {
    const results = await Promise.allSettled(contexts.map((context) => context.close()))
    if (server.listening) { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) }
    assert.equal(results.filter((result) => result.status === "rejected").length, 0)
    assert.equal(closed.size, contexts.length, "both guard contexts must report closed")
    assert.ok(contexts.every((context) => context.pages().length === 0), "closed guard contexts retain no pages")
    assert.equal(browser.contexts().length, 0, "all scenario and guard contexts must be gone before global browser cleanup")
  }
})

/**
 * The section, its real English copy, and a desktop shell whose answers the test
 * scripts. Everything else is the smallest stub that keeps the component honest:
 * the QR encoder, `next/image` and the button all behave like the real ones as
 * far as this component can observe.
 */
const stubsBySpec = {
    "next/image": `
      const React = require("react");
      module.exports = (props) => React.createElement("img", { src: props.src, alt: props.alt });
      module.exports.default = module.exports;
    `,
    qrcode: `
      const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
      exports.toDataURL = async () => PIXEL;
      exports.default = { toDataURL: exports.toDataURL };
    `,
    "@/components/ui/button": `
      const React = require("react");
      exports.Button = (props) => React.createElement(
        "button",
        { type: props.type || "button", disabled: props.disabled, onClick: props.onClick },
        props.children,
      );
    `,
    "@/components/ui/switch": `
      const React = require("react");
      exports.Switch = (props) => React.createElement("button", {
        type: "button", role: "switch", "aria-label": props["aria-label"],
        "aria-checked": props.checked, disabled: props.disabled,
        onClick: () => props.onCheckedChange(!props.checked),
      });
    `,
    "@/lib/localization/codevalancheSettingsLocaleKeys": "exports.asCodevalancheSettingsTranslationKey = (key) => key;",
    "@/lib/localization/codevalancheSettingsLocalization": `
      const { CODEVALANCHE_ENGLISH_TEXTS: CODEVALANCHE_SETTINGS_MESSAGES_EN } = require("@/lib/localization/codevalancheEnglishTexts");
      const plural = new Intl.PluralRules("en");
      exports.translateCodevalancheSettings = (key, values) => {
        const message = CODEVALANCHE_SETTINGS_MESSAGES_EN[key];
        if (message === undefined) return key;
        let copy = typeof message === "string"
          ? message
          : (message[plural.select(Number(values && values.count))] || message.other);
        for (const [name, value] of Object.entries(values || {})) {
          copy = copy.split("{" + name + "}").join(String(value));
        }
        return copy;
      };
      exports.formatCodevalancheSettingsRelativeTime = () => "2 minutes ago";
    `,
}

let browserBundle: Promise<string> | undefined
function buildBrowserBundle(): Promise<string> {
  // Only the script is shared. Each page runs it in a fresh context with its own shell and clock.
  return browserBundle ??= buildCodevalancheChromiumBundle({ entry: browserEntry(), stubsBySpec })
}

/**
 * The scriptable shell. `configure` changes what the next call answers, which is
 * how a test plays out "the phone paired just now" without touching the DOM.
 */
function browserEntry(): string {
  return `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { CodevalancheDesktopMobileBridgeSection } from "@/app/studio/settings/_components/CodevalancheDesktopMobileBridgeSection";

    const config: any = {
      capability: true,
      shell: true,
      state: null,
      devicesResult: { ok: true, devices: [] },
      rejectGetState: false,
      pairingTtlMs: 300_000,
      temporaryActivationTtlMs: null,
      devicesQueue: [],
      getStateQueue: [],
      // An older shell has no enable/disable at all, and the card must not offer
      // to connect a phone on one. Off by default so every test written before
      // the access commands existed keeps exercising that build.
      accessCommands: false,
    };
    const deferredDevices = new Map();
    const deferredStates = new Map();
    let root: any = null;

    const api = {
      getState: async () => {
        (globalThis as any).__connections.stateCalls += 1;
        if (config.rejectGetState) throw new Error("ipc_rejected");
        const next = Array.isArray(config.getStateQueue) ? config.getStateQueue.shift() : null;
        if (next && typeof next.defer === "string") {
          return new Promise((resolve) => { deferredStates.set(next.defer, resolve); });
        }
        return next && next.result ? next.result : config.state;
      },
      listDevices: async () => {
        (globalThis as any).__connections.listCalls += 1;
        const next = Array.isArray(config.devicesQueue) ? config.devicesQueue.shift() : null;
        if (next && typeof next.defer === "string") {
          return new Promise((resolve) => { deferredDevices.set(next.defer, resolve); });
        }
        const result = next && next.result ? next.result : config.devicesResult;
        return config.freshPhone && result.ok ? { ...result, devices: result.devices.map((device: any) => ({ ...device, lastSeenAt: Date.now() })) } : result;
      },
      openPairing: async () => ({
        ok: true,
        code: "482913",
        expiresAt: Date.now() + config.pairingTtlMs,
        endpoints: config.state ? config.state.endpoints : [],
        qrPayload: JSON.stringify({ v: 3, code: "482913" }),
      }),
      revokeDevice: async (deviceId: string) => {
        (globalThis as any).__connections.revokeCalls.push(deviceId);
        if (config.removeOnRevoke) {
          config.devicesResult = { ...config.devicesResult, devices: config.devicesResult.devices.filter((device: any) => device.deviceId !== deviceId) };
        }
        return { ok: true };
      },
      approveDevice: async (deviceId: string) => {
        (globalThis as any).__connections.approveCalls.push(deviceId);
        if (config.approveResult) return config.approveResult;
        config.devicesResult = { ...config.devicesResult, devices: config.devicesResult.devices.map((device: any) => {
          if (device.deviceId !== deviceId) return device;
          const { approval, matchNumber, ...allowed } = device;
          return allowed;
        }) };
        return { ok: true };
      },
      renameDevice: async (deviceId: string, name: string) => {
        (globalThis as any).__connections.renameCalls.push({ deviceId, name });
        if (config.renameResult) return config.renameResult;
        config.devicesResult = { ...config.devicesResult, devices: config.devicesResult.devices.map((device: any) => device.deviceId === deviceId ? { ...device, name } : device) };
        return { ok: true, name };
      },
      revokeAllDevices: async () => {
        (globalThis as any).__connections.revokeAllCalls += 1;
        const revokedCount = config.devicesResult.devices.length;
        config.devicesResult = { ok: true, devices: [] };
        config.state = { ...config.state, deviceCount: 0 };
        return { ok: true, deviceCount: 0, revokedCount, pushTokensRemoved: 0 };
      },
      enable: async () => {
        (globalThis as any).__connections.enableCalls += 1;
        return { ok: true, accessEnabled: true };
      },
      disable: async () => {
        (globalThis as any).__connections.disableCalls += 1;
        return { ok: true, accessEnabled: false };
      },
    };

    function install() {
      delete (window as any).codevalancheDesktop;
      if (!config.shell) return;
      const surface: any = { ...api };
      if (!config.accessCommands) {
        delete surface.enable;
        delete surface.disable;
      }
      if (config.olderShellWithoutDeviceManagement) {
        delete surface.renameDevice;
        delete surface.revokeAllDevices;
      }
      if (config.olderShellWithoutPcs) delete surface.approveDevice;
      (window as any).codevalancheDesktop = {
        capabilities: { mobileBridge: config.capability },
        mobileBridge: surface,
      };
    }

    function paint() {
      (globalThis as any).__connections.painted = false;
      if (root) root.unmount();
      root = createRoot(document.getElementById("root"));
      render();
    }

    function render() {
      root.render(
        React.createElement(
          Painted,
          null,
          React.createElement(CodevalancheDesktopMobileBridgeSection),
        ),
      );
    }

    // React 18 renders asynchronously, so a test that read the DOM straight
    // after mount() saw an empty body and blamed the copy.
    function Painted(props: any) {
      React.useEffect(() => {
        (globalThis as any).__connections.painted = true;
      });
      return props.children;
    }

    (globalThis as any).__connections = {
      painted: false,
      enableCalls: 0,
      disableCalls: 0,
      listCalls: 0,
      stateCalls: 0,
      renameCalls: [] as any[],
      approveCalls: [] as string[],
      revokeCalls: [] as string[],
      revokeAllCalls: 0,
      phone: ${JSON.stringify(PHONE)},
      readyState: ${JSON.stringify(READY_STATE)},
      mount(overrides: any) {
        Object.assign(config, overrides || {});
        // The browser's installed clock owns this deadline. Transpilation and
        // browser setup must not spend a synthetic authority's trial lifetime.
        if (Number.isFinite(config.temporaryActivationTtlMs)) {
          config.state = {
            ...config.state,
            accessActivation: { temporary: true, expiresAt: Date.now() + config.temporaryActivationTtlMs },
          };
        }
        install();
        paint();
      },
      configure(next: any) {
        Object.assign(config, next || {});
      },
      hasDeferredRead(kind: "devices" | "state", label: string) {
        return (kind === "devices" ? deferredDevices : deferredStates).has(label);
      },
      resolveDevices(label: string, result: any) {
        const resolve = deferredDevices.get(label);
        if (!resolve) throw new Error("No deferred device list named " + label);
        deferredDevices.delete(label);
        resolve(result);
      },
      resolveState(label: string, result: any) {
        const resolve = deferredStates.get(label);
        if (!resolve) throw new Error("No deferred bridge state named " + label);
        deferredStates.delete(label);
        resolve(result);
      },
      remount: paint,
      rerender: render,
      unmount() { root?.unmount(); root = null; },
    };
  `
}
