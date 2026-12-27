import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { batchRows } from "../../supabase/error-reports/functions/codevalanche-error-reports/validation.mjs"

const ROUTE = "/api/codevalanche-desktop/error-reports"
/** The page asks the shell for the saved language; the shell answers it from this computer. */
const LANGUAGE_READ = "GET /api/codevalanche-desktop/settings"

/** A server on this computer in place of the app's shell: it keeps every request but the language read. */
async function localServer(t: TestContext) {
  const requests: { method: string; path: string; body: string }[] = []
  const server = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => { body += chunk })
    request.on("end", () => {
      if (`${request.method} ${request.url}` !== LANGUAGE_READ) requests.push({ method: request.method ?? "", path: request.url ?? "", body })
      response.writeHead(200, { "content-type": "application/json" }).end(request.url === ROUTE ? '{"ok":true,"accepted":1}' : '{"ok":true}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve) }))
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests }
}

/** The real panel, boot, consent, queue and sender; only the session and the icons are fixed. */
const bundleFor = (identity: "guest" | "account") => buildCodevalancheChromiumBundle({
  stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
  stubsByModule: {
    "lib/codevalanche/session/codevalancheSessionStore": `
      const snapshot={authorized:true,sessionGeneration:1,session:${identity === "account"
        ? '{tenantId:"acct-1",userId:"1f0e7c1a-0000-4000-8000-000000000001",identitySource:"supabase-account",sourceVersion:"1",email:"person@example.test"}'
        : '{tenantId:"local-dev",userId:"local-user",identitySource:"local-dev",sourceVersion:null}'}}
      exports.getCodevalancheSessionSnapshot=exports.getCodevalancheSessionServerSnapshot=()=>snapshot
      exports.subscribeToCodevalancheSession=()=>()=>{}
      exports.beginCodevalancheSessionBoundRequest=()=>({generation:1})
      exports.mayCodevalancheSessionBoundRequestPublish=()=>true`,
  },
  entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {CodevalancheProvideFeedbackPanel} from "@/app/studio/settings/_components/feedback/CodevalancheProvideFeedbackPanel"
    import {CodevalancheErrorReportsBoot} from "@/app/studio/_components/CodevalancheErrorReportsBoot"
    import {recordCodevalancheError,flushCodevalancheErrorReports} from "@/lib/codevalanche/errorReports/codevalancheErrorReports.ts"
    import {recordDesktopAccountEvent} from "@/lib/codevalanche/session/codevalancheDesktopAccountAnalytics.ts"
    window.fail=(input)=>recordCodevalancheError(input)
    window.flush=()=>flushCodevalancheErrorReports()
    window.usage=()=>Promise.all(["app_opened","login_started","login_succeeded","first_success"].map(name=>recordDesktopAccountEvent(name)))
    createRoot(document.getElementById("root")).render(<><CodevalancheErrorReportsBoot/><CodevalancheProvideFeedbackPanel/></>)
    window.__ready=true
  `,
})

for (const identity of ["guest", "account"] as const) {
  test(`${identity}: "Help improve the app" is there, off; nothing leaves until it is on, then only the listed fields`, async (t) => {
    const { origin, requests } = await localServer(t)
    const { page, errors } = await openCodevalancheChromiumBundle(t, await bundleFor(identity), { origin })
    page.setDefaultTimeout(7500)
    const outside: string[] = []
    page.on("request", (request) => { if (new URL(request.url()).origin !== origin) outside.push(request.url()) })
    const control = page.getByRole("switch", { name: "Help improve the app" })
    const fail = (input: Record<string, unknown>) => page.evaluate((value) => (window as any).fail(value), input)
    const settled = () => page.evaluate(() => (window as any).flush())
    const failure = {
      code: "AGENT_RUN_FAILED", screen: "conversation", step: "send_message", ai: "codex",
      message: "C:\\Users\\person\\secret.txt", email: "person@example.test",
    }

    assert.equal(await control.getAttribute("aria-checked"), "false")
    assert.equal(await fail(failure), false)
    await page.evaluate(() => (window as any).usage())
    await settled()
    assert.deepEqual(requests, [], "off: not one request")
    assert.equal(await page.evaluate(() => localStorage.getItem("codevalanche.error-reports.queue")), null, "off: nothing is kept for later")

    await control.click()
    assert.equal(await control.getAttribute("aria-checked"), "true")
    await page.evaluate(() => (window as any).usage())
    await settled()
    assert.deepEqual(requests, [], "turning it on sends no usage statistics")
    assert.equal(await fail(failure), true)
    assert.equal(await fail(failure), false, "the same error goes once a day")
    await settled()
    assert.deepEqual(requests.map(({ method, path }) => `${method} ${path}`), [`POST ${ROUTE}`])
    const sent = JSON.parse(requests[0].body)
    assert.deepEqual(Object.keys(sent), ["reports"])
    const { os, hour, ...rest } = sent.reports[0]
    assert.deepEqual(rest, { code: "AGENT_RUN_FAILED", screen: "conversation", step: "send_message", ai: "codex" })
    assert.match(os, /^(windows|macos|linux)( \d{1,2})?$/u)
    assert.match(hour, /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/u)
    assert.equal(sent.reports.length, 1)
    // The shell adds the version (native_route_error_reports_tests.rs); the live service's own check takes the result.
    assert.equal(batchRows({ appVersion: "1.1.90", ...sent })?.length, 1)

    await page.reload()
    await page.waitForFunction(() => (window as any).__ready === true)
    await page.locator('[role="switch"][aria-checked="true"]').waitFor()
    await control.click()
    assert.equal(await control.getAttribute("aria-checked"), "false")
    assert.equal(await fail({ code: "SCREEN_CRASHED", screen: "settings" }), false)
    await settled()
    assert.equal(requests.length, 1, "off again: nothing more leaves")
    assert.deepEqual(outside, [])
    assert.deepEqual(errors, [])
  })
}

const ANALYTICS = ["consent", "account-device-choices", "installation", "first-success"].map((name) => `codevalanche.analytics.${name}`)

for (const [place, imports, element] of [
  ["Studio", 'import Layout from "@/desktop/studio-static/app/studio/layout"', "<Layout><i/></Layout>"],
  ["small window", 'import {StaticWindowCompanions} from "@/desktop/studio-static/components/StaticWindowCompanions"', "<StaticWindowCompanions/>"],
] as const) {
  test(`${place}: what an older build kept about usage statistics leaves the disk too, and turns nothing on`, async (t) => {
    const { origin, requests } = await localServer(t)
    const nothing = (name: string) => `exports.${name}=()=>null`
    const bundle = await buildCodevalancheChromiumBundle({
      stubsBySpec: { "next/navigation": 'exports.usePathname=()=>"/studio"' },
      stubsByModule: {
        "app/studio/_components/StudioLayoutChrome": "exports.StudioLayoutChrome=(p)=>p.children",
        "app/studio/_components/boot/CodevalancheStudioStaticNavigationProvider": "exports.CodevalancheStudioStaticNavigationProvider=(p)=>p.children",
        "desktop/studio-static/components/StaticStudioRendererPreferencesGate": "exports.useStaticStudioGuestChoice=()=>false",
        "app/studio/_components/onboarding/CodevalancheOnboardingGate": nothing("CodevalancheOnboardingGate"),
        "app/studio/_components/CodevalancheStudioQuitGate": nothing("CodevalancheStudioQuitGate"),
        "app/studio/_components/CodevalancheStudioPageHeartbeat": nothing("CodevalancheStudioPageHeartbeat"),
        "app/studio/_components/storage/CodevalancheStorageDialog": nothing("CodevalancheStorageHost"),
        "app/studio/_components/CodevalancheStudioUiStatePicker": nothing("CodevalancheStudioUiStatePicker"),
        "app/_components/AppToaster": nothing("AppToaster"),
      },
      entry: `
        import React from "react"
        import {createRoot} from "react-dom/client"
        ${imports}
        // An older build left "false" here once and the "yes" on the disk; the code came back from there.
        localStorage.setItem("codevalanche.analytics.consent","false")
        localStorage.setItem("codevalanche.analytics.installation","installation-code")
        createRoot(document.getElementById("root")).render(${element})
        window.__ready=true
      `,
    })
    const { page, errors } = await openCodevalancheChromiumBundle(t, bundle, { origin })
    const written = await page.waitForFunction(() => localStorage.getItem("codevalanche.error-reports.consent") !== null)
      .then(() => page.waitForRequest((request) => request.method() === "PATCH", { timeout: 5000 }).catch(() => null))
    assert.ok(written || requests.some((request) => request.method === "PATCH"), "nothing was written to the disk")
    const kept = JSON.parse(written?.postData() ?? requests.find((request) => request.method === "PATCH")!.body).rendererPreferences
    assert.deepEqual(kept, { ...Object.fromEntries(ANALYTICS.map((key) => [key, null])), "codevalanche.error-reports.consent": "false" })
    assert.deepEqual(await page.evaluate((keys) => keys.map((key) => localStorage.getItem(key)), ANALYTICS), [null, null, null, null])
    assert.deepEqual(errors, [])
  })
}

test("when the choice cannot be saved the switch stays off and says so; an old yes does not survive", async (t) => {
  const { origin, requests } = await localServer(t)
  const { page } = await openCodevalancheChromiumBundle(t, await bundleFor("guest"), { origin })
  const control = page.getByRole("switch", { name: "Help improve the app" })
  const block = (on: boolean) => page.evaluate((blocked) => {
    const own = window as any
    own.setItem ??= Storage.prototype.setItem
    Storage.prototype.setItem = blocked ? () => { throw new DOMException("full", "QuotaExceededError") } : own.setItem
  }, on)
  await block(true)
  await control.click()
  assert.equal(await page.getByRole("alert").textContent(), "Could not save this choice. Error reports stay off.")
  assert.equal(await control.getAttribute("aria-checked"), "false")
  await block(false)
  await control.click()
  assert.equal(await control.getAttribute("aria-checked"), "true")
  await block(true)
  await control.click()
  assert.equal(await control.getAttribute("aria-checked"), "false")
  assert.equal(await page.evaluate(() => (window as any).fail({ code: "SCREEN_CRASHED", screen: "settings" })), false)
  assert.deepEqual(requests, [])
})
