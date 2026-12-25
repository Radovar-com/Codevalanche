import { buildCodevalancheChromiumBundle } from '../_helpers/codevalancheChromiumComponentBundle.mts'
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import path from "node:path"
import test, { after, type TestContext } from "node:test"

const runtimeRequire = createRequire(import.meta.url)
const COMPONENT_PATH = path.join(
  process.cwd(),
  "app", "studio", "_components", "CodevalancheStudioSidebarUpdateNotice.tsx",
)
const VIEW_PATH = path.join(process.cwd(), "lib", "desktop", "codevalancheDesktopStagedInstallClient.ts")
// Exercise legacy-key fallback through the real storage helper.
const RENAMED_WEB_STORAGE_PATH = path.join(process.cwd(), "lib", "ui", "codevalancheRenamedWebStorage.ts")
// Audit UI-04: "Later" announces the kept version; compiled for the same reason
// (no imports of its own).
const DURABLE_PREFERENCE_EVENTS_PATH = path.join(process.cwd(), "lib", "ui", "codevalancheDurableRendererPreferenceEvents.ts")
/**
 * The one owner of the update state (H26). Compiled from the real source rather
 * than stubbed for the same reason as the storage helper above: it imports
 * nothing but a type, and the cadence, the shared read and the monotonic
 * snapshot are exactly what this suite drives through the notice.
 */
const UPDATE_STATE_OWNER_PATH = path.join(process.cwd(), "lib", "desktop", "updates", "codevalancheDesktopUpdateStateOwner.ts")
/**
 * L2-E: the shared restart gate the notice asks before it restarts anything.
 * Compiled from the real sources, down to the Running presentation rule it
 * counts with, so the mounted cases below prove the shipped question and not a
 * stub of it. The dialog double displays the same props as the real primitive.
 */
const RESTART_GATE_HOOK_PATH = path.join(process.cwd(), "app", "studio", "_components", "useCodevalancheRestartGate.tsx")
const RESTART_GATE_MODEL_PATH = path.join(process.cwd(), "app", "studio", "_components", "codevalancheStudioRestartGateModel.ts")
const RUNNING_WORK_PRESENTATION_PATH = path.join(process.cwd(), "app", "studio", "_components", "codevalancheRunningWorkPresentation.ts")
// The one run status table the running-work presentation reads (pure data, type-only imports).
const RUN_STATUS_TABLE_PATH = path.join(process.cwd(), "lib", "agent", "codevalancheAgentRunStatusTable.ts")
const SUBAGENT_PRESENTATION_PATH = path.join(process.cwd(), "app", "studio", "_components", "codevalancheSubagentPresentation.ts")
const ENGLISH_STUDIO_BUNDLE_PATH = path.join(process.cwd(), "lib", "localization", "bundles", "enStudio.ts")

type UpdateState = {
  status: string
  currentVersion: string
  latestVersion: string
  bytesDownloaded: number
  totalBytes: number | null
  resumed: boolean
  failureCode: string
  enabled: boolean
}

// Real mounted Sidebar and About card use the shipped hook, shared coordinator,
// owner, countdown and client. Native transport and preference reads are seams.
test("actual Sidebar and About share idle-only countdown, Later and one native launch", async (t) => {
  const typescript = runtimeRequire("typescript") as typeof import("typescript")
  const identities = Object.fromEntries(await Promise.all(["playwright", "react", "react-dom", "scheduler", "typescript"].map(async name => [name, JSON.parse(await fs.readFile(runtimeRequire.resolve(name+"/package.json"),"utf8")).version])))
  assert.deepEqual(identities, { playwright:"1.66.1", react:"19.3.1", "react-dom":"19.3.1", scheduler:"0.28.0", typescript:"5.9.3" })
  const bundle = await buildBrowserBundle(typescript)
  const state: UpdateState = { status:"ready_to_install", currentVersion:"0.1.0", latestVersion:"0.2.0", bytesDownloaded:4096, totalBytes:4096, resumed:false, failureCode:"", enabled:true }
  const server = createServer((request,response) => {
    if(request.url === "/bundle.js") { response.writeHead(200,{"content-type":"application/javascript; charset=utf-8"}); response.end(bundle); return }
    if(request.url === "/api/codevalanche-desktop/update/download") { response.writeHead(200,{"content-type":"application/json"}); response.end(JSON.stringify({ok:true,state})); return }
    response.writeHead(200,{"content-type":"text/html; charset=utf-8"}); response.end('<main id="root"></main><script src="/bundle.js"></script>')
  })
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve))
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())))
  const address=server.address(); assert.ok(address && typeof address === "object")
  const context = await openUpdateContext(t)
  const page=await context.newPage(); const errors:string[]=[]
  page.setDefaultTimeout(5_000)
  page.on("pageerror",error=>errors.push(error.message))
  await page.goto('http://127.0.0.1:'+address.port+'/')
  const sidebar=page.getByTestId("codevalanche-sidebar-update-notice"), about=page.getByTestId("mounted-about")
  try { await sidebar.waitFor({state:"visible"}); await about.waitFor({state:"visible"}) }
  catch(error) { throw new Error("mounted update callers failed: "+JSON.stringify(errors),{cause:error}) }
  for(const mode of ["busy","unknown","publication-rejected"]) {
    await page.evaluate(mode=>globalThis.__codevalancheSidebarUpdateHarness.setMode(mode),mode)
    const restart = about.getByRole("button",{name:"Restart to update",exact:true})
    await restart.click()
    await about.getByRole("alert").waitFor({state:"visible"})
    assert.equal(await restart.isEnabled(),true,"a refusal leaves Restart to update available")
    assert.equal(await page.getByRole("alertdialog").count(),0)
    assert.deepEqual(await page.evaluate(()=>globalThis.__codevalancheSidebarUpdateHarness.launches()),[])
    const { restartOrder } = await page.evaluate(()=>globalThis.__codevalancheSidebarUpdateHarness.facts())
    assert.deepEqual(restartOrder, mode === "publication-rejected" ? ["publish", "publication-refused"] : ["publish", "publication-accepted", "observe"])
    t.diagnostic(`${mode}: ${restartOrder.join(" → ")}`)
  }
  await page.evaluate(()=>globalThis.__codevalancheSidebarUpdateHarness.setMode("free"))
  await about.getByRole("button",{name:"Restart to update",exact:true}).click()
  await sidebar.getByTestId("codevalanche-update-countdown").waitFor({state:"visible"})
  await about.getByTestId("codevalanche-update-countdown").waitFor({state:"visible"})
  assert.match(await sidebar.getByTestId("codevalanche-update-countdown").textContent()||"",/10 seconds/u)
  await about.getByTestId("codevalanche-update-countdown").getByRole("button",{name:"Later",exact:true}).click()
  await sidebar.waitFor({state:"detached"})
  assert.equal(await about.getByTestId("codevalanche-update-countdown").count(),0)
  assert.equal(await page.evaluate(()=>localStorage.getItem("codevalanche-studio:update-notice-dismissed")),"0.2.0")
  await about.getByRole("button",{name:"Restart to update",exact:true}).click()
  await sidebar.waitFor({state:"visible"}); await sidebar.getByTestId("codevalanche-update-countdown").waitFor({state:"visible"})
  assert.equal(await page.evaluate(()=>localStorage.getItem("codevalanche-studio:update-notice-dismissed")),"")
  await page.waitForTimeout(1100)
  await page.evaluate(()=>globalThis.__codevalancheSidebarUpdateHarness.setMode("busy"))
  await sidebar.getByTestId("codevalanche-update-countdown").waitFor({state:"detached"})
  assert.deepEqual(await page.evaluate(()=>globalThis.__codevalancheSidebarUpdateHarness.launches()),[])
  await page.evaluate(()=>globalThis.__codevalancheSidebarUpdateHarness.setMode("free"))
  await about.getByRole("button",{name:"Restart to update",exact:true}).click()
  await sidebar.getByTestId("codevalanche-update-countdown").waitFor({state:"visible"})
  await page.waitForTimeout(500)
  assert.deepEqual(await page.evaluate(()=>globalThis.__codevalancheSidebarUpdateHarness.launches()),[])
  await page.waitForFunction(()=>globalThis.__codevalancheSidebarUpdateHarness.launches().length===1,undefined,{timeout:13000})
  const facts=await page.evaluate(()=>globalThis.__codevalancheSidebarUpdateHarness.facts())
  assert.equal(facts.launches.length,1); assert.equal(facts.launches[0]?.version,"0.2.0"); assert.equal(facts.launches[0]?.acknowledgement,null)
  assert.ok(facts.launches[0]!.at-facts.freeStartedAt>=10000,JSON.stringify(facts))
  assert.ok(facts.observations>=11,"a fresh native observation every second and at deadline")
  assert.equal(facts.restartOrder.at(-1), "launch")
  assert.deepEqual(facts.restartOrder.slice(0,-1), Array.from({length:facts.observations},()=>["publish","publication-accepted","observe"]).flat())
  t.diagnostic(`accepted: ${facts.observations} publications confirmed before native observation; one launch`)
  assert.equal(facts.restartIntentRequests,0); assert.equal(await page.getByRole("alertdialog").count(),0); assert.deepEqual(errors,[])
  await page.evaluate(()=>localStorage.setItem("codevalanche-studio:update-notice-dismissed","0.2.0"))
  const reopened=await context.newPage(); await reopened.goto('http://127.0.0.1:'+address.port+'/')
  await reopened.getByTestId("mounted-about").waitFor({state:"visible"})
  assert.equal(await reopened.getByTestId("codevalanche-sidebar-update-notice").count(),0)
  await reopened.evaluate(()=>{localStorage.removeItem("codevalanche-studio:update-notice-dismissed");localStorage.setItem("creator-studio:update-notice-dismissed","0.2.0")})
  await reopened.reload(); await reopened.getByTestId("mounted-about").waitFor({state:"visible"})
  assert.equal(await reopened.getByTestId("codevalanche-sidebar-update-notice").count(),0)
  assert.equal(await reopened.evaluate(()=>localStorage.getItem("codevalanche-studio:update-notice-dismissed")),"0.2.0")
})

test("actual Sidebar preserves installing visibility, available Later, download progress and legacy readiness", async (t) => {
  const harness = await openMountedUpdateHarness(t, "installing")
  const { page, context, origin, commands } = harness
  const notice = page.getByTestId("codevalanche-sidebar-update-notice")
  await notice.waitFor({ state:"visible" })
  assert.equal(await notice.getAttribute("data-update-status"), "installing")
  assert.match(await notice.textContent() || "", /Installing update/u)
  assert.equal(await notice.getByRole("button").count(), 0)
  assert.deepEqual(commands, [])
  harness.setState("available")
  await page.evaluate(() => globalThis.__codevalancheSidebarUpdateHarness.refresh())
  await notice.getByRole("button", { name:"Download update", exact:true }).waitFor({ state:"visible" })
  await notice.getByRole("button", { name:"Later", exact:true }).click()
  await notice.waitFor({ state:"detached" })
  await page.evaluate(() => globalThis.__codevalancheSidebarUpdateHarness.remount())
  await page.waitForTimeout(50)
  assert.equal(await notice.count(), 0, "available Later survives a real unmount/remount")
  const reopened = await context.newPage()
  await reopened.goto(origin)
  await reopened.getByTestId("mounted-about").waitFor({ state:"visible" })
  assert.equal(await reopened.getByTestId("codevalanche-sidebar-update-notice").count(), 0, "available Later survives a new renderer")
  await reopened.evaluate(() => localStorage.clear())
  await reopened.reload()
  const reopenedNotice = reopened.getByTestId("codevalanche-sidebar-update-notice")
  await reopenedNotice.getByRole("button", { name:"Download update", exact:true }).click()
  await reopenedNotice.getByRole("progressbar", { name:"Installer download progress" }).waitFor({ state:"attached" })
  assert.equal(await reopenedNotice.getByRole("progressbar").getAttribute("aria-valuenow"), "25")
  assert.deepEqual(commands, ["download"])
  harness.setState("downloaded")
  await reopened.evaluate(() => globalThis.__codevalancheSidebarUpdateHarness.refresh())
  await reopenedNotice.getByRole("button", { name:"Install and restart", exact:true }).waitFor({ state:"visible" })
  await reopenedNotice.getByRole("button", { name:"Install and restart", exact:true }).click()
  await reopenedNotice.getByTestId("codevalanche-update-countdown").waitFor({ state:"visible" })
  assert.deepEqual(await reopened.evaluate(() => globalThis.__codevalancheSidebarUpdateHarness.launches()), [], "legacy ready follows the same countdown, never immediate open/install")
  await reopenedNotice.getByTestId("codevalanche-update-countdown").getByRole("button", { name:"Later", exact:true }).click()
  await reopenedNotice.waitFor({ state:"detached" })
})

test("actual native final refusal is a sentence and never retries with an acknowledgement or restart intent", async (t) => {
  const { page } = await openMountedUpdateHarness(t, "ready_to_install")
  const notice = page.getByTestId("codevalanche-sidebar-update-notice")
  await notice.getByRole("button", { name:"Install and restart", exact:true }).waitFor({ state:"visible" })
  await page.evaluate(() => {
    globalThis.__codevalancheSidebarUpdateHarness.setMode("free")
    globalThis.__codevalancheSidebarUpdateHarness.setLaunchError("update_backend_drain_incomplete")
  })
  await notice.getByRole("button", { name:"Install and restart", exact:true }).click()
  await notice.getByRole("alert").waitFor({ state:"visible", timeout:13_000 })
  const said = await notice.getByRole("alert").textContent() || ""
  assert.equal(said, "Some tasks were still finishing, so the restart did not start. Nothing was changed; try again in a moment.")
  assert.doesNotMatch(said, /update_|_[a-z]+_/u)
  await page.waitForTimeout(100)
  const facts = await page.evaluate(() => globalThis.__codevalancheSidebarUpdateHarness.facts())
  assert.equal(facts.launches.length, 1, "a changed native final fence refuses once; no automatic retry")
  assert.equal(facts.launches[0]?.acknowledgement, null)
  assert.equal(facts.restartIntentRequests, 0)
  assert.equal(await page.getByRole("alertdialog").count(), 0)
})

// Update rollback, phase 2: the restored build reads `lastInstall` once from the
// native getState and says the update did not install, with no update offered,
// until the person dismisses it for that attempt; a later attempt shows again.
test("actual Sidebar says a rolled-back update did not install, once per attempt", async (t) => {
  const rolledBack = { outcome:"rolled_back", targetVersion:"0.2.0", restoredVersion:"0.1.0", reason:"install_failed", attemptId:"journal-Local.Codevalanche.Installer.42.7" }
  const { page, context, origin } = await openMountedUpdateHarness(t, "up-to-date", rolledBack)
  const notice = page.getByTestId("codevalanche-sidebar-update-rollback-notice")
  await notice.waitFor({ state:"visible" })
  assert.equal(await page.getByTestId("codevalanche-sidebar-update-notice").count(), 0, "nothing to install: only the rollback sentence")
  assert.equal(await notice.locator("p").textContent(), "The update to 0.2.0 did not install. Codevalanche was restored to 0.1.0.")
  await notice.getByRole("button", { name:"Dismiss", exact:true }).click()
  await notice.waitFor({ state:"detached" })
  assert.equal(await page.evaluate(() => localStorage.getItem("codevalanche-studio:update-rollback-notice-dismissed")), rolledBack.attemptId)
  await page.evaluate(() => globalThis.__codevalancheSidebarUpdateHarness.remount())
  await page.waitForTimeout(50)
  assert.equal(await notice.count(), 0, "dismissed survives a remount")
  const reopened = await context.newPage()
  await reopened.goto(origin)
  await reopened.getByTestId("mounted-about").waitFor({ state:"visible" })
  await reopened.waitForTimeout(50)
  assert.equal(await reopened.getByTestId("codevalanche-sidebar-update-rollback-notice").count(), 0, "dismissed survives a new renderer")
  await reopened.evaluate(() => localStorage.setItem("codevalanche-studio:update-rollback-notice-dismissed", "journal-Local.Codevalanche.Installer.41.3"))
  await reopened.reload()
  await reopened.getByTestId("codevalanche-sidebar-update-rollback-notice").waitFor({ state:"visible" })
  for (const other of [{ ...rolledBack, outcome:"incomplete" }, { ...rolledBack, outcome:"succeeded", restoredVersion:"" }]) {
    await context.addInitScript(value => { globalThis.__codevalancheLastInstallFixture = value }, other)
    const quiet = await context.newPage()
    await quiet.goto(origin)
    await quiet.getByTestId("mounted-about").waitFor({ state:"visible" })
    await quiet.waitForTimeout(50)
    assert.equal(await quiet.getByTestId("codevalanche-sidebar-update-rollback-notice").count(), 0, other.outcome + " says nothing")
  }
})

// W6 item 3: a rollback because the new version failed to start twice says so,
// and without the analytics consent nothing is reported; a rollback for another
// reason does not even read the consent.
test("actual Sidebar says the previous version is back after failed starts, and reports nothing without consent", async (t) => {
  const bootFailed = { outcome:"rolled_back", targetVersion:"0.2.0", restoredVersion:"0.1.0", reason:"boot-failed:fatal:sidecar_start_failed", attemptId:"journal-Local.Codevalanche.Installer.43.1" }
  const { page, context, origin } = await openMountedUpdateHarness(t, "up-to-date", bootFailed)
  const notice = page.getByTestId("codevalanche-sidebar-update-rollback-notice")
  await notice.waitFor({ state:"visible" })
  assert.equal(await notice.getAttribute("data-boot-failed"), "true")
  assert.equal(await notice.locator("p").textContent(), "Restored the previous version (0.1.0): version 0.2.0 failed to start twice in a row.")
  await page.waitForTimeout(50)
  assert.equal(await page.evaluate(() => globalThis.__codevalancheConsentReads || 0), 1, "the consent is asked once")
  assert.equal(await page.evaluate(() => (globalThis.__codevalancheFeedbackSent || []).length), 0, "no consent: nothing leaves the device")
  assert.equal(await page.evaluate(() => localStorage.getItem("codevalanche-studio:update-boot-failure-reported")), null)
  await context.addInitScript(value => { globalThis.__codevalancheLastInstallFixture = value }, { ...bootFailed, reason:"install_failed" })
  const other = await context.newPage()
  await other.goto(origin)
  await other.getByTestId("codevalanche-sidebar-update-rollback-notice").waitFor({ state:"visible" })
  assert.equal(await other.getByTestId("codevalanche-sidebar-update-rollback-notice").getAttribute("data-boot-failed"), null)
  await other.waitForTimeout(50)
  assert.equal(await other.evaluate(() => globalThis.__codevalancheConsentReads || 0), 0, "another rollback reason never reads the consent")
})

async function openMountedUpdateHarness(t: TestContext, initialStatus: string, lastInstall?: unknown) {
  const typescript = runtimeRequire("typescript") as typeof import("typescript")
  const bundle = await buildBrowserBundle(typescript)
  let state: UpdateState = { status:initialStatus, currentVersion:"0.1.0", latestVersion:"0.2.0", bytesDownloaded:4096, totalBytes:4096, resumed:false, failureCode:"", enabled:true }
  const commands: string[] = []
  const server = createServer(async (request, response) => {
    if (request.url === "/bundle.js") { response.writeHead(200,{"content-type":"application/javascript; charset=utf-8"}); response.end(bundle); return }
    if (request.url === "/api/codevalanche-desktop/update/download") {
      if (request.method === "POST") {
        let body = ""; for await (const chunk of request) body += String(chunk)
        const action = (JSON.parse(body) as {action:string}).action; commands.push(action)
        if (action === "download") state = { ...state, status:"downloading", bytesDownloaded:1024 }
      }
      response.writeHead(200,{"content-type":"application/json"}); response.end(JSON.stringify({ok:true,state})); return
    }
    response.writeHead(200,{"content-type":"text/html; charset=utf-8"}); response.end('<main id="root"></main><script src="/bundle.js"></script>')
  })
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve))
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address(); assert.ok(address && typeof address === "object")
  const context = await openUpdateContext(t)
  if (lastInstall !== undefined) await context.addInitScript(value => { globalThis.__codevalancheLastInstallFixture = value }, lastInstall)
  const page = await context.newPage(); page.setDefaultTimeout(5_000)
  const errors: string[] = []; page.on("pageerror",error => errors.push(error.message))
  const origin = 'http://127.0.0.1:'+address.port+'/'
  await page.goto(origin)
  await page.getByTestId("mounted-about").waitFor({state:"visible"})
  assert.deepEqual(errors, [])
  return { page, context, origin, commands, setState(status:string) { state = { ...state, status } } }
}

// Share the executable and script, keeping a fresh origin, storage, renderer and state per case.
let browser: import("playwright").Browser | undefined
after(async () => { await browser?.close() })

async function openUpdateContext(t: TestContext) {
  const { chromium } = runtimeRequire("playwright") as typeof import("playwright")
  browser ??= await chromium.launch({ headless: true })
  const context = await browser.newContext()
  t.after(() => context.close())
  return context
}

let browserBundle: Promise<string> | undefined
function buildBrowserBundle(typescript: typeof import("typescript")): Promise<string> {
  return browserBundle ??= prepareBrowserBundle(typescript)
}

async function prepareBrowserBundle(typescript: typeof import("typescript")): Promise<string> {
  // Retain every original transpilation diagnostic independently of which
  // dependencies the current renderer happens to load.
  for (const file of [
    COMPONENT_PATH,
    VIEW_PATH,
    RENAMED_WEB_STORAGE_PATH,
    UPDATE_STATE_OWNER_PATH,
    RESTART_GATE_HOOK_PATH,
    RESTART_GATE_MODEL_PATH,
    RUNNING_WORK_PRESENTATION_PATH,
    SUBAGENT_PRESENTATION_PATH,
    ENGLISH_STUDIO_BUNDLE_PATH,
    DURABLE_PREFERENCE_EVENTS_PATH,
    RUN_STATUS_TABLE_PATH,
  ]) await compileExactProductionSource(typescript, file)
  for (const file of [
    "lib/localization/bundles/enCoordinator.ts",
    "lib/localization/bundles/enIosDevice.ts",
    "lib/localization/bundles/enAndroidDevice.ts",
    "lib/localization/bundles/enArtifacts.ts",
    "lib/localization/bundles/enBrowserAgent.ts",
    "lib/ui/codevalancheStudioBackgroundReads.ts",
    "lib/localization/codevalancheLimitErrorMessages.ts",
    "lib/generated/contracts/workspace-routes/index.ts",
    "lib/agent/codevalancheAgentErrorPresentation.ts",
    "lib/agent/codevalancheRustFailureCodes.ts",
    "lib/agent/codevalancheSecretLikeRedaction.ts",
    "lib/codevalanche/redaction/secretShapes.ts",
    "lib/desktop/codevalancheDesktopUpdateErrors.ts",
    "lib/errors/applicationError.ts",
    "lib/localization/bundles/enWebRemote.ts",
    "app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx",
    "app/studio/_components/useCodevalancheDesktopUpdateInstallCoordinator.ts",
    "app/studio/_components/useCodevalancheDesktopPowerActivity.ts",
    "app/studio/_components/codevalancheRunningWorkPowerClaims.ts",
    "app/studio/_components/CodevalancheDesktopUpdateCountdown.tsx",
    "lib/desktop/updates/codevalancheDesktopUpdateInstallOwner.ts",
    "lib/desktop/updates/codevalancheDesktopUpdateInstallCoordinator.ts",
    "lib/desktop/codevalancheDesktopUpdateUiContract.ts",
    "lib/desktop/codevalancheDesktopPowerActivity.ts",
    "lib/desktop/codevalancheDesktopPowerClient.ts",
    "lib/desktop/codevalancheDesktopPowerSources.ts",
    "app/studio/settings/_components/codevalancheDesktopSettingsObservationPolicy.ts",
    "lib/ui/settings-layout-styles.ts",
    "lib/ui/surface-styles.ts",
    // Update rollback, phase 2: the restored build's notice, rendered by the
    // sidebar notice. The harness bridge has no updates.getState, so it reads
    // no record and renders nothing; the cases below are unchanged by it.
    "app/studio/_components/CodevalancheStudioSidebarRollbackNotice.tsx",
    "lib/desktop/updates/codevalancheDesktopUpdateRollbackNotice.ts",
    // W6 item 3: the crash report after a rollback for failed starts (real code).
    "app/studio/_components/codevalancheStudioBootFailureReport.ts",
    "lib/codevalanche/errorReports/codevalancheErrorReports.ts",
    "lib/codevalanche/errorReports/codevalancheErrorReportCatalog.ts",
  ]) await compileExactProductionSource(typescript, path.join(process.cwd(), file))

  return buildCodevalancheChromiumBundle({
    entry: browserEntry(),
    stubsBySpec: {
      "lucide-react": iconModule(),
      "@/components/ui/icons": "module.exports = require('lucide-react');",
    },
    stubsByModule: {
      // Restart prompts and refusal messages use the shipped English bundle.
      "lib/localization/codevalancheStudioLocalization": `
        const copy = {
          "studio.core.installerDownloadProgress": "Installer download progress",
          "studio.core.openInstaller": "Open installer",
          "studio.core.hideThisVersionUntilANewerUpdateIsAvailable": "Hide this version until a newer update is available",
          "studio.core.later": "Later",
          "studio.core.installAndRestart": "Install and restart"
        };
        const english = require("@/lib/localization/bundles/enStudio.ts").CODEVALANCHE_STUDIO_MESSAGES_EN;
        const format = (message, values) => {
          let text = message;
          if (text && typeof text === "object") text = values && Number(values.count) === 1 && text.one !== undefined ? text.one : text.other;
          return String(text).replace(/\\{([a-zA-Z][a-zA-Z0-9_]*)\\}/g, (whole, name) => values && values[name] !== undefined ? String(values[name]) : whole);
        };
        exports.translateCodevalancheStudio = (key, values) => {
          const message = copy[key] !== undefined ? copy[key] : english[key];
          return message === undefined ? key : format(message, values);
        };
        exports.useCodevalancheStudioLocalization = () => ({ t: exports.translateCodevalancheStudio });
        exports.translateCodevalancheStudioMessage = (message) => exports.translateCodevalancheStudio(message.key, message.values);
        exports.readCodevalancheStudioFormattingLocale = () => "en";
      `,
      "lib/desktop/updates/codevalancheDesktopAppUpdateLifecycle": `exports.createCodevalancheDesktopAppUpdateLifecycle = () => ({ tick: async () => ({ outcome: "disabled" }), invalidateSettings() {} });`,
      "app/studio/_components/codevalancheStudioCliAutoUpdate": `exports.getCodevalancheStudioCliAutoUpdateLifecycle = () => ({ tick: async () => ({ outcome: "disabled" }), invalidateSettings() {} });`,
      "lib/desktop/settings/codevalancheDesktopSettingsClient": `exports.fetchCodevalancheDesktopSettings = async () => ({ ok: true, settings: { updates: { automaticDownload: false } } });`,
      "lib/desktop/updates/codevalancheDesktopUpdateAutoDownload": `exports.normalizeCodevalancheDesktopUpdateSettings = (value) => ({ automaticDownload: value && value.automaticDownload === true });`,
      "components/ui/confirm-dialog": confirmDialogModule(),
      // The full-width notice does not render the rail's popover.
      "components/ui/anchored-popover": "exports.AnchoredPopover = ({ children }) => children;",
      // Exercise the real boot-failure report with counted consent and feedback calls.
      "lib/codevalanche/session/codevalancheDesktopAccountAnalytics": "exports.readDesktopAnalyticsConsent = () => { globalThis.__codevalancheConsentReads = (globalThis.__codevalancheConsentReads || 0) + 1; return globalThis.__codevalancheAnalyticsConsentFixture === true; };",
      "lib/codevalanche/session/codevalancheDesktopAccountSignalsClient": "exports.isDesktopAccountSignalsEnabled = () => false;",
      "app/studio/settings/_components/feedback/codevalancheFeedbackSubmit": "exports.resolveCodevalancheFeedbackPlatform = () => 'windows'; exports.submitCodevalancheFeedback = async (input) => { (globalThis.__codevalancheFeedbackSent = globalThis.__codevalancheFeedbackSent || []).push(input); return { id: 'fb_1' }; };",
      "lib/desktop/codevalancheDesktopBackgroundActivityPolicy": "exports.planCodevalancheDesktopPoll = input => ({intervalMs:input.baseIntervalMs});",
      "app/studio/settings/_components/codevalancheDesktopSettingsSectionActivity": "exports.useCodevalancheDesktopSettingsSectionActive = () => true;",
      "lib/localization/codevalancheSettingsLocalization": "exports.translateCodevalancheSettings = key => key;",
      "components/ui/select": "for(const id of ['Select','SelectContent','SelectItem','SelectTrigger','SelectValue']) exports[id]=()=>null;",
      "components/ui/switch": "exports.Switch=()=>null;",
      "components/ui/progress": "const React=require('react');exports.ProgressBar=input=>React.createElement('div',{role:'progressbar','aria-label':input.label,'aria-valuenow':input.value===null?undefined:Math.round(input.value*100)});",
      "app/studio/settings/_components/CodevalancheDesktopSettingsAtoms": "const React=require('react');exports.CodevalancheSettingsCannotSaveBanner=input=>React.createElement('div',{role:'alert'},input.reason);",
      "app/studio/settings/_components/CodevalancheSettingsRow": "const React=require('react');exports.CodevalancheSettingsRow=input=>React.createElement('div',null,React.createElement('div',null,input.title),input.description?React.createElement('p',null,input.description):null,input.children);",
    },
  })
}

async function compileExactProductionSource(
  typescript: typeof import("typescript"),
  absolutePath: string,
): Promise<void> {
  const source = await fs.readFile(absolutePath, "utf8")
  const result = typescript.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      jsx: typescript.JsxEmit.ReactJSX,
      module: typescript.ModuleKind.CommonJS,
      target: typescript.ScriptTarget.ES2022,
    },
    fileName: absolutePath,
    reportDiagnostics: true,
  })
  const errors = (result.diagnostics || []).filter(
    (diagnostic) => diagnostic.category === typescript.DiagnosticCategory.Error,
  )
  assert.equal(errors.length, 0, errors.map((diagnostic) => diagnostic.messageText).join("\n"))
}

function browserEntry(): string {
  return `
    globalThis.process.env.NODE_ENV = "development";
    const React=require("react"), {createRoot}=require("react-dom/client");
    const Sidebar=require("@/app/studio/_components/CodevalancheStudioSidebarUpdateNotice").CodevalancheStudioSidebarUpdateNotice;
    const About=require("@/app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx").CodevalancheDesktopUpdateDownloadCard;
    let mode="free",observations=0,freeStartedAt=0,restartIntentRequests=0,launchError="";const launches=[], restartOrder=[];
    const originalFetch=globalThis.fetch;globalThis.fetch=(url,...args)=>{if(String(url).includes("restart-intent"))restartIntentRequests++;return originalFetch(url,...args);};
    globalThis.codevalancheDesktop={enabled:true,power:{
      getStatus:async()=>({ok:true,activityState:"active"}),
      publishActivity:async(claims)=>{restartOrder.push("publish");if(!Array.isArray(claims)||claims.length)throw new Error("Expected the idle renderer claim snapshot");await Promise.resolve();const ok=mode!=="publication-rejected";restartOrder.push(ok?"publication-accepted":"publication-refused");return {ok};}
    },updates:{
      observeRestart:async(version,rollback)=>{restartOrder.push("observe");observations++;return mode==="unknown"?{ok:false,error:"update_activity_unavailable"}:{ok:true,observation:{schema:"codevalanche.update-restart-activity@1",nonce:"a".repeat(48),fingerprint:"b".repeat(64),version,rollback,activeTaskCount:mode==="busy"?1:0,observedAtMs:Date.now()}};},
      installAndRestart:async(version,acknowledgement)=>{restartOrder.push("launch");launches.push({version,acknowledgement:acknowledgement===undefined?null:acknowledgement,at:performance.now()});return launchError?{ok:false,error:launchError}:{ok:true};},
      openStagedInstaller:async version=>{launches.push({version,acknowledgement:null,at:performance.now()});return {ok:true};}
    }};
    if(globalThis.__codevalancheLastInstallFixture!==undefined)globalThis.codevalancheDesktop.updates.getState=async()=>({status:"up-to-date",lastInstall:globalThis.__codevalancheLastInstallFixture});
    let root;function mount(){root=createRoot(document.getElementById("root"));root.render(React.createElement(React.Fragment,null,React.createElement(Sidebar),React.createElement("section",{"data-testid":"mounted-about"},React.createElement(About))));}mount();
    globalThis.__codevalancheSidebarUpdateHarness={setMode(value){mode=value;restartOrder.length=0;if(value==="free"){freeStartedAt=performance.now();observations=0;}},setLaunchError(value){launchError=value;},refresh(){const contract=require("@/lib/desktop/codevalancheDesktopUpdateUiContract");return require("@/lib/desktop/updates/codevalancheDesktopUpdateStateOwner").getCodevalancheDesktopUpdateStateOwner(contract.readCodevalancheDesktopUpdateState).refreshNow();},remount(){root.unmount();mount();},launches:()=>launches.slice(),facts:()=>({launches:launches.slice(),observations,freeStartedAt,restartIntentRequests,restartOrder:restartOrder.slice()})};
  `
}

function confirmDialogModule(): string {
  return `
    const React = require("react");
    exports.ConfirmDialog = (props) => props.open
      ? React.createElement("div", { role: "alertdialog", "data-testid": props.testId },
          React.createElement("h2", null, props.title),
          React.createElement("p", null, props.description),
          React.createElement("button", { type: "button", onClick: () => props.onOpenChange(false) }, props.cancelLabel || "Cancel"),
          React.createElement("button", { type: "button", onClick: () => props.onConfirm() }, props.confirmLabel))
      : null;
  `
}

function iconModule(): string {
  return `
    const React = require("react");
    const icon = (name) => (props) => React.createElement("svg", { ...props, "data-icon": name });
    for (const name of ["Download", "ExternalLink", "Pause", "RefreshCw", "Info", "X"]) exports[name] = icon(name);
  `
}

// Mounted cases load the real contract. Keep the independent parity check
// for the historical visibility double over the entire input matrix.
test("the stubbed update contract still agrees with the shipped notice-visibility rule", async () => {
  const real = await import("../../lib/desktop/codevalancheDesktopUpdateUiContract.ts")
  const stub: Record<string, unknown> = {}
  new Function("exports", "require", updateUiContractModule())(stub, runtimeRequire)
  const stubbed = stub.buildCodevalancheDesktopUpdateNoticeVisibility as typeof real.buildCodevalancheDesktopUpdateNoticeVisibility
  assert.equal(typeof stubbed, "function", "the stub must still export the visibility rule")

  const statuses = [
    "idle", "checking", "up-to-date", "available", "downloading", "paused",
    "verifying", "downloaded", "ready_to_install", "installing", "failed",
    "recovery-required",
  ] as const
  let compared = 0
  for (const status of statuses) {
    for (const latestVersion of ["", "0.2.1"]) {
      for (const deferredVersion of ["", "0.2.1", "0.2.0"]) {
        for (const busy of [false, true]) {
          const state = { ...real.EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE, status, latestVersion }
          const input = { state, busy, deferredVersion }
          assert.deepEqual(
            stubbed(input as never),
            real.buildCodevalancheDesktopUpdateNoticeVisibility(input as never),
            `the stub disagrees with the shipped rule for ${JSON.stringify({ status, latestVersion, deferredVersion, busy })}`,
          )
          compared += 1
        }
      }
    }
  }
  assert.equal(compared, statuses.length * 2 * 3 * 2)
})

function updateUiContractModule(): string {
  return `
    const EMPTY = { status: "idle", currentVersion: "", latestVersion: "", bytesDownloaded: 0, totalBytes: null, resumed: false, failureCode: "", enabled: false };
    exports.EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE = EMPTY;
    exports.isCodevalancheDesktopUpdateSurfaceAvailable = () => Boolean(globalThis.codevalancheDesktop);
    exports.isCodevalancheDesktopUpdateReadyToInstall = (status) => status === "ready_to_install" || status === "downloaded";
    exports.isCodevalancheDesktopUpdateStateActive = (state) => ["checking", "downloading", "verifying"].includes(state.status);
    exports.buildCodevalancheDesktopUpdateNoticeVisibility = (input) => {
      const status = input.state.status;
      const canDefer = (status === "available" || status === "failed" || status === "ready_to_install" || status === "downloaded") && Boolean(input.state.latestVersion);
      const shouldShow = input.busy || (status !== "idle" && status !== "up-to-date");
      return { visible: shouldShow && !(canDefer && input.deferredVersion === input.state.latestVersion), canDefer };
    };
    exports.readCodevalancheDesktopUpdateState = async () => {
      const response = await fetch("/api/codevalanche-desktop/update/download", { cache: "no-store" });
      return (await response.json()).state || EMPTY;
    };
    exports.sendCodevalancheDesktopUpdateCommand = async (action) => {
      const response = await fetch("/api/codevalanche-desktop/update/download", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) });
      return await response.json();
    };
    exports.buildCodevalancheDesktopUpdateTransferView = (state) => {
      const percentKnown = Number.isFinite(state.totalBytes) && state.totalBytes > 0;
      const percent = percentKnown ? Math.round(state.bytesDownloaded / state.totalBytes * 100) : 0;
      if (state.status === "installing") return { statusLabel: "Installing update…", detail: "", tone: "info", primaryAction: "none", primaryActionLabel: "", secondaryActions: [], showProgress: false, percentKnown, percent, progressLabel: "", resumedNotice: "", errorDetail: "" };
      if (state.status === "available") return { statusLabel: "Update available", detail: "", tone: "info", primaryAction: "download", primaryActionLabel: "Download update", secondaryActions: [], showProgress: false, percentKnown, percent, progressLabel: "", resumedNotice: "", errorDetail: "" };
      if (state.status === "downloading") return { statusLabel: "Downloading", detail: "", tone: "info", primaryAction: "none", primaryActionLabel: "", secondaryActions: ["pause", "cancel"], showProgress: true, percentKnown, percent, progressLabel: "", resumedNotice: "", errorDetail: "" };
      if (state.status === "downloaded") return { statusLabel: "Downloaded", detail: "", tone: "success", primaryAction: "install-restart", primaryActionLabel: "Install and restart", secondaryActions: ["open-installer"], showProgress: false, percentKnown, percent, progressLabel: "", resumedNotice: "", errorDetail: "" };
      return { statusLabel: state.status, detail: "", tone: "neutral", primaryAction: "none", primaryActionLabel: "", secondaryActions: [], showProgress: false, percentKnown, percent, progressLabel: "", resumedNotice: "", errorDetail: "" };
    };
  `
}

declare global {
  var __codevalancheLastInstallFixture: unknown
  var __codevalancheConsentReads: number | undefined
  var __codevalancheFeedbackSent: unknown[] | undefined
  var __codevalancheSidebarUpdateHarness: {
    setMode: (mode:string)=>void
    setLaunchError: (error:string)=>void
    refresh: ()=>Promise<unknown>
    remount: ()=>void
    launches: ()=>Array<{version:string;acknowledgement:unknown;at:number}>
    facts: ()=>{launches:Array<{version:string;acknowledgement:unknown;at:number}>;observations:number;freeStartedAt:number;restartIntentRequests:number;restartOrder:string[]}
  }
}
