import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const identity = { canonicalId: "windows-exe:notepad", digest: "ab" }
const app = (displayName: string) => ({ id: displayName.toLowerCase(), identity: { ...identity, canonicalId: "windows-exe:" + displayName }, displayName, isRunning: true, windows: [] })
const status = {
  ok: true, rules: [], apps: [{ ...app("Broken"), isRunning: "later" }, app("Notepad")],
  capabilities: {
    platform: "windows", capture: true, accessibility: true, input: true, globalEscape: true,
    screenRecordingPermission: "not_required", accessibilityPermission: "not_required",
  },
}
const target = { id: "7", appId: "notepad", title: "Shopping list", bounds: { x: 0, y: 0, width: 640, height: 480 }, scaleFactor: 1, controlTier: "full" }
const session = { id: "s", runId: "r", turnId: "t", target, startedAtMs: 9 }

for (const [name, activeSession, title] of [
  ["its own details are readable", session, "Shopping list"],
  ["its own details are not readable either", { ...session, target: null }, "settings.computerUse.approvedApplication"],
] as const) test("a running session can be stopped beside an unreadable app row when " + name, async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheSettingsLocalization": `
        exports.translateCodevalancheSettings = key => key
        exports.createCodevalancheSettingsMessage = key => ({ key })
        exports.translateCodevalancheSettingsMessage = message => message.key`,
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheLocalization=()=>({translator:{t:key=>key}});exports.useCodevalancheTextDirection=()=>\"ltr\"",
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheDesktopSettingsComputerUseSection as Section } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsComputerUseSection"
      window.stops = 0
      const status = ${JSON.stringify({ ...status, activeSession })}
      const done = async () => ({ ok: true })
      window.codevalancheDesktop = {
        computerUseStatus: async () => window.stops ? { ...status, activeSession: null } : status,
        computerUseStop: async () => { window.stops++; return { ok: true, activeSessionId: null } },
        computerUseOpenPermissionSettings: done, computerUseUpsertRule: done, computerUseRevokeRule: done,
      }
      const node = document.createElement("main")
      document.body.appendChild(node)
      createRoot(node).render(<Section settings={{ enabled: true }} isSaving={false} canSave onChange={() => {}} />)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  page.setDefaultTimeout(5000)
  const stop = page.getByRole("button", { name: "settings.computerUse.stop", exact: true })
  await stop.waitFor()
  await page.getByText(title, { exact: true }).waitFor()
  await page.getByText("settings.computerUse.statusUnreadable").waitFor()
  await page.getByRole("combobox").click()
  assert.deepEqual(await page.getByRole("option").allInnerTexts(), ["Notepad"])
  await page.keyboard.press("Escape")
  await stop.click()
  await stop.waitFor({ state: "detached" })
  assert.equal(await page.evaluate(() => (window as unknown as { stops: number }).stops), 1)
  assert.deepEqual(errors, [])
})
