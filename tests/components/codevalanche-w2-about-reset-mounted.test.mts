import { buildSharedBrowserDependencies } from "../_helpers/astra135SharedBrowserDependencies.mts"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import ts from "typescript"
import { CODEVALANCHE_LOCALE_BUNDLE_EN } from "../helpers/localizedTexts.mts"
import { CODEVALANCHE_LOCALE_BUNDLE_RO } from "../helpers/localizedTexts.mts"
import { scriptLiteral } from "../_helpers/scriptLiteral.mts"
const ROOT = path.join(import.meta.dirname, "..", "..")
const requireRuntime = createRequire(import.meta.url)
const ABOUT = "app/studio/_components/CodevalancheStudioDesktopTitleBar.tsx"
const RESET = "app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx"
const UPDATES = "app/studio/settings/_components/CodevalancheDesktopSettingsUpdatesSection.tsx"
async function source(file: string): Promise<string> {
  return process.env.CODEVALANCHE_W2_BASE_RED === "1" ? execFileSync("git", ["show", `15e5cf037:${file}`], { cwd: ROOT, encoding: "utf8", windowsHide: true }) : fs.readFile(path.join(ROOT, file), "utf8")
}
const compile = (text: string) => ts.transpileModule(text, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
async function openHarness(kind: "about" | "reset" | "updates" | "card", locale = "en") {
  const factories: Record<string, string> = {}
  for (const [pkg, filename, id] of [
    ["react", "react.development.js", "react"],
    ["react", "react-jsx-runtime.development.js", "react/jsx-runtime"],
    ["react-dom", "react-dom.development.js", "react-dom"],
    ["react-dom", "react-dom-client.development.js", "react-dom/client"],
    ["scheduler", "scheduler.development.js", "scheduler"],
  ]) factories[id!] = await fs.readFile(path.join(path.dirname(requireRuntime.resolve(`${pkg}/package.json`)), "cjs", filename!), "utf8")
  factories["@/components/ui/button"] = `const R=require('react');exports.Button=R.forwardRef((p,r)=>R.createElement('button',{...p,ref:r,variant:undefined,size:undefined},p.children));`
  factories["@/components/ui/switch"] = `const R=require('react');exports.Switch=p=>R.createElement('button',{'data-action':p['data-action'],role:'switch','aria-label':p['aria-label'],'aria-checked':p.checked,disabled:p.disabled,onClick:()=>p.onCheckedChange(!p.checked)});`
  factories["@/components/ui/confirm-dialog"] = `exports.ConfirmDialog=()=>null;`
  factories["@/components/ui/checkbox"] = compile(await source("components/ui/checkbox.tsx"))
  factories["@/lib/localization/codevalancheSettingsTranslationKey"] = `exports.asCodevalancheSettingsTranslationKey=k=>k;`
  factories["@/lib/ui/settings-layout-styles"] = compile(await source("lib/ui/settings-layout-styles.ts"))
  factories["@/lib/ui/surface-styles"] = compile(await source("lib/ui/surface-styles.ts"))
  const messages = locale === "ro" ? CODEVALANCHE_LOCALE_BUNDLE_RO.messages : CODEVALANCHE_LOCALE_BUNDLE_EN.messages
  factories["copy"] = `const M=${scriptLiteral(messages)}; const t=(k,v)=>{let s=M[k];if(typeof s!=='string')s=s?.other||k;for(const [n,x]of Object.entries(v||{}))s=s.split('{'+n+'}').join(x);return s;};exports.t=t;`
  factories["@/lib/localization/codevalancheSettingsLocalization"] = `const {t}=require('copy');exports.translateCodevalancheSettings=t;exports.createCodevalancheSettingsMessage=(key,values)=>({key,values});exports.translateCodevalancheSettingsMessage=m=>t(m.key,m.values);`
  factories["@/lib/localization/codevalancheLocalizationRuntime"] = `exports.useCodevalancheLocalization=()=>({translator:{t:require('copy').t}});`
  factories["@/lib/desktop/updates/codevalancheDesktopUpdateAutoDownload"] = `exports.createCodevalancheDesktopUpdateSettings=(on,previous)=>({...previous,automaticDownload:on});`
  factories["@/lib/desktop/codevalancheDesktopUpdateUiContract"] = `exports.isCodevalancheDesktopUpdateReadyToInstall=s=>s==="ready_to_install";exports.isCodevalancheDesktopUpdateSurfaceAvailable=()=>true;exports.readCodevalancheDesktopUpdateState=async()=>({enabled:true});`
  factories["@/lib/desktop/codevalancheDesktopStagedInstallClient"] = `exports.checkCodevalancheDesktopUpdateInstallsAtQuit=async()=>true;`
  // Linux 1.1.85.2: the updates section asks which platform it runs on (pure reader of the desktop marker).
  factories["@/lib/desktop/codevalancheDesktopModeClient"] = compile(await source("lib/desktop/codevalancheDesktopModeClient.ts"))
  factories["@/lib/desktop/updates/codevalancheDesktopUpdateStateOwner"] = `exports.getCodevalancheDesktopUpdateStateOwner=()=>({snapshot:()=>({state:{enabled:true}}),subscribe:()=>()=>{}});`
  if (kind === "about") {
    const full = await source(ABOUT)
    const slice = full.slice(full.indexOf("function CodevalancheStudioAboutDialog("), full.indexOf("function CodevalancheStudioDesktopTitleBarIconButton("))
    factories["product"] = compile(`import {useEffect,useState,Suspense} from 'react';import {Button} from '@/components/ui/button';const studioT=require('copy').t;const X=()=>null;const CODEVALANCHE_STUDIO_ABOUT_FALLBACK_VERSION='';const CODEVALANCHE_STUDIO_ABOUT_FALLBACK_RELEASED='';const CODEVALANCHE_STUDIO_ABOUT_COMPANY='Radovar';const codevalancheStudioDesktopNoDragStyle={};const useCodevalancheModalDialogFocus=()=>({dialogRef:null,onKeyDown:()=>{}});const formatCodevalancheDesktopReleaseDate=()=>'';const CodevalancheDesktopUpdateDownloadCard=()=>require('react').createElement('button',{'data-native-update-control':true},'Update');const resolveCodevalancheDesktopExternalHost=()=>globalThis.codevalancheDesktop;const openCodevalancheDesktopExternalWithBrowserFallback=async(host,url)=>host.openExternal(url);const FullscreenLayer=({className,...p})=>require('react').createElement('div',{...p,className:'fixed inset-0 '+(className||'')});const DialogSurface=({children})=>require('react').cloneElement(children,{role:'dialog','aria-modal':'true'});${slice.replace('function CodevalancheStudioAboutDialog(', 'export function Product(')}`)
  } else if (kind === "card") {
    const full = await source("app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx")
    const slice = full.slice(full.indexOf("export function CodevalancheDesktopUpdateDownloadCard("), full.indexOf("const CODEVALANCHE_NOTIFICATION_FREQUENCY_OPTIONS:"))
    factories["product"] = compile(`import {useEffect,useState,useRef} from 'react';import {Button} from '@/components/ui/button';const settingsT=require('copy').t;const EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE={enabled:true,status:"idle"};const useCodevalancheRestartGate=()=>({dialog:null});const useCodevalancheDesktopSettingsSectionActive=()=>true;const decideCodevalancheDesktopSettingsObservation=()=>({observe:true});const isCodevalancheDesktopUpdateStateActive=()=>false;const readCodevalancheDesktopPowerStatus=async()=>({ok:true,activityState:'active'});const planCodevalancheDesktopPoll=()=>({intervalMs:5000});const readCodevalancheDesktopUpdateState=async()=>({enabled:true});const owner={snapshot:()=>({state:EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,observedAtMs:Date.now()}),subscribe:()=>()=>{},observe:()=>({setIntervalMs(){},release(){}})};const getCodevalancheDesktopUpdateStateOwner=()=>owner;const isCodevalancheDesktopUpdateSurfaceAvailable=()=>true;const presentCodevalancheDesktopUpdateCheckQuietly=state=>state;const readCodevalancheDesktopUpdateCheckFailureStreak=()=>0;const buildCodevalancheDesktopUpdateTransferView=()=>({statusLabel:'Up to date',tone:'neutral',primaryAction:'check',primaryActionLabel:'Check for updates',secondaryActions:[]});const studioT=require('copy').t;const describeCodevalancheRestartRefusal=()=>({key:'studio.update.ready.action',values:{}});const useCodevalancheDesktopUpdateInstallCoordinator=()=>({snapshot:{version:'',phase:'idle',remainingSeconds:0,error:''},active:false,request:async()=>({outcome:'cancelled'}),defer(){}});const CodevalancheDesktopUpdateCountdown=()=>null;${slice.replace('export function CodevalancheDesktopUpdateDownloadCard(', 'export function Product(')}`)
  } else factories["product"] = compile(await source(kind === "reset" ? RESET : UPDATES)) + `\nexports.Product=exports.${kind === "reset" ? "CodevalancheDesktopSafeResetSection" : "CodevalancheDesktopSettingsUpdatesSection"};`
  if (kind === "reset") {
    // The whole contract as one module, so that a new import inside it cannot leave the page unable to start.
    const contract = await build({ entryPoints: [path.join(ROOT, "lib/generated/contracts/desktop-host/index.ts")], bundle: true, format: "cjs", write: false, logLevel: "silent", alias: { "@": ROOT } })
    factories["../../../../lib/generated/contracts/desktop-host/index.ts"] = contract.outputFiles[0]!.text
  }
  for (const [id, code] of Object.entries(await buildSharedBrowserDependencies())) if (!(id in factories)) factories[id] = code
  const props = kind === "about" ? { open: true, buildInfo: { version: "0.2.9089", generatedAt: "" } } : kind === "reset" ? { currentProjectName: "Demo", currentProjectPath: "C:\\project" } : kind === "card" ? { inline: true } : { settings: { automaticDownload: true }, canSave: true, isSaving: false, deliveryAvailability: "available" }
  const factoryCode = Object.entries(factories).map(([name, body]) => `${scriptLiteral(name)}:function(module,exports,require){${body}\n}`).join(",")
  const script = `const process={env:{NODE_ENV:'development'}};const F={${factoryCode}}, C={};function require(id){if(C[id])return C[id].exports;if(!F[id])throw Error('unmocked '+id);const m={exports:{}};C[id]=m;F[id](m,m.exports,require);return m.exports;}const R=require('react');require('react-dom/client').createRoot(document.getElementById('root')).render(R.createElement(()=>{const [extra,change]=R.useState({});globalThis.__changeProps=change;return R.createElement(require('product').Product,{...${scriptLiteral(props)},...extra,onClose:()=>{},onChange:()=>{}})}));`
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  const failures: string[] = []
  page.on("pageerror", error => failures.push(error.message))
  await page.addInitScript(() => {
    const planId = "a".repeat(64)
    const host = globalThis as unknown as { codevalancheDesktop: unknown; __calls: unknown[]; __unsafe: boolean }
    host.__calls = []
    host.__unsafe = false
    host.codevalancheDesktop = { openExternal: async (url: string) => { host.__calls.push(["external", url]); return { ok: true } }, safeReset: {
      preview: async (paths: string[]) => { host.__calls.push(["preview", paths]); return { ok: true, plan: { schemaVersion: 1, planId, targets: host.__unsafe ? [{ path: "C:\\project", category: "selected_project", kind: "directory", fingerprint: "project" }] : [{ path: "C:\\state\\settings.json", category: "settings", kind: "file", fingerprint: "settings" }], preserved: [{ path: "C:\\state\\webview2", category: "settings", reason: "window_storage_preserved" }], refused: [] } } },
      apply: async (paths: string[], id: string) => { host.__calls.push(["apply", paths, id]); return { ok: true, report: { schemaVersion: 1, planId: id, completed: true, removed: [{ path: "C:\\state\\agent-turns", category: "conversation_state", reason: "removed_at_next_start" }], preserved: [{ path: "C:\\state\\webview2", category: "settings", reason: "window_storage_preserved" }], refused: [] } } },
    } }
  })
  await page.route("http://w2-settings.test/**", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><meta charset="utf-8"><div id="root"></div><script>${script.replaceAll("</script", "<\\/script")}</script>` }))
  await page.goto("http://w2-settings.test/")
  try {
    await page.waitForSelector(kind === "about" ? "[role=dialog]" : kind === "reset" ? "[data-action=preview-safe-reset]" : kind === "card" ? "[data-update-presentation], button" : "[data-action=toggle-automatic-update-download]", { timeout: 5_000 })
    assert.deepEqual(failures, [], "real component mounts without errors")
  } catch (error) {
    await browser.close()
    throw new Error(`mount failed: ${failures.join("; ")}`, { cause: error })
  }
  assert.deepEqual(failures, [], "real component mounts without errors")
  return { page, close: () => browser.close() }
}

test("W2 mounted About uses transparent theme-aware SVG marks", async t => {
  const h = await openHarness("about"); t.after(h.close)
  if (process.env.CODEVALANCHE_W2_SCREENSHOT_DIR) await h.page.screenshot({ path: path.join(process.env.CODEVALANCHE_W2_SCREENSHOT_DIR, "W2-C-about-mounted.png"), fullPage: true })
  const images = await h.page.locator("[role=dialog] img").evaluateAll(nodes => nodes.map(node => node.getAttribute("src")))
  assert.ok(images.length >= 2)
  for (const asset of images) {
    assert.match(asset!, /^\/codevalanche-mark(?:-light)?\.svg$/)
    assert.doesNotMatch(await fs.readFile(path.join(ROOT, "public", asset!), "utf8"), /<rect\b/)
  }
})
test("W2 mounted Radovar opens the external browser", async t => {
  const h = await openHarness("about"); t.after(h.close)
  const link = h.page.getByRole("link", { name: "Radovar" })
  assert.equal(await link.count(), 1)
  assert.equal(await link.getAttribute("href"), "https://radovar.com")
  await link.click()
  assert.deepEqual(await h.page.evaluate(() => (globalThis as unknown as { __calls: unknown[] }).__calls), [["external", "https://radovar.com"]])
})
test("W2 mounted About is one centred card: one version line, no update control, OK only", async t => {
  const h = await openHarness("about"); t.after(h.close)
  // Owner, 11 Oct 2026: checking for updates lives in Help and Settings ▸ About.
  assert.equal(await h.page.locator("[data-native-update-control], [data-about-version-update]").count(), 0)
  assert.equal(await h.page.locator("[data-about-version]").count(), 1)
  assert.match(await h.page.locator("[data-about-version]").textContent() ?? "", /^Version 0\.2\.9089$/)
  assert.deepEqual(await h.page.locator("[role=dialog] button").allTextContents(), ["OK"])
  assert.equal(await h.page.getByRole("dialog", { name: "About Codevalanche" }).count(), 1)
})
test("W2 mounted automatic update copy stays compact in English and Romanian", async t => {
  for (const locale of ["en", "ro"]) {
    const h = await openHarness("updates", locale); t.after(h.close)
    assert.equal(await h.page.locator("p").count(), 1)
    const bundle = locale === "ro" ? CODEVALANCHE_LOCALE_BUNDLE_RO : CODEVALANCHE_LOCALE_BUNDLE_EN
    assert.equal(await h.page.locator("p").textContent(), bundle.messages["settings.updates.automaticDownload.compactDescription"])
  }
})
test("W2 mounted reset removes project-folder deletion and preservation panels", async t => {
  const h = await openHarness("reset"); t.after(h.close)
  assert.equal(await h.page.locator("[data-action=safe-reset-delete-project-folder]").count(), 0)
  assert.equal(await h.page.getByText("Always preserved", { exact: true }).count(), 0)
})
test("W2 mounted reset preview and apply send no project paths", async t => {
  const h = await openHarness("reset"); t.after(h.close)
  await h.page.locator("[data-action=preview-safe-reset]").click()
  await h.page.locator("[data-action=confirm-safe-reset-plan]").check()
  await h.page.locator("[data-action=apply-safe-reset]").click()
  await h.page.waitForFunction(() => (globalThis as unknown as { __calls: unknown[] }).__calls.length === 2)
  assert.deepEqual(await h.page.evaluate(() => (globalThis as unknown as { __calls: unknown[] }).__calls), [["preview", []], ["apply", [], "a".repeat(64)]])
})
test("W2 mounted reset refuses an old host plan targeting a project root", async t => {
  const h = await openHarness("reset"); t.after(h.close)
  await h.page.evaluate(() => { (globalThis as unknown as { __unsafe: boolean }).__unsafe = true })
  await h.page.locator("[data-action=preview-safe-reset]").click()
  await h.page.waitForSelector("[role=alert], [data-action=confirm-safe-reset-plan]", { timeout: 3_000 })
  assert.equal(await h.page.locator("[data-action=confirm-safe-reset-plan]").count(), 0)
  assert.deepEqual(await h.page.evaluate(() => (globalThis as unknown as { __calls: unknown[] }).__calls), [["preview", []]])
})

test("W2 mounted real update card supports inline presentation without the duplicated card title", async t => {
  const h = await openHarness("card"); t.after(h.close)
  const card = h.page.locator("[data-update-presentation=inline]")
  assert.equal(await card.count(), 1)
  assert.doesNotMatch(await card.getAttribute("class") ?? "", /(?:^|\s)(?:rounded-xl|border|p-5)(?:\s|$)/)
  assert.equal(await card.getByRole("button", { name: "Check for updates" }).count(), 1)
  assert.equal(await card.getByText("Update download", { exact: true }).count(), 0)
})
test("W2 mounted reset says what is only removed at the next start", async t => {
  for (const [locale, bundle] of [["en", CODEVALANCHE_LOCALE_BUNDLE_EN], ["ro", CODEVALANCHE_LOCALE_BUNDLE_RO]] as const) {
    const h = await openHarness("reset", locale); t.after(h.close)
    const sentence = h.page.getByText(String(bundle.messages["settings.restore.restAtNextStart"]), { exact: true })
    await h.page.locator("[data-action=preview-safe-reset]").click()
    // What stays is said before the plan is confirmed.
    await h.page.getByText(String(bundle.messages["settings.restore.reason.windowStorage"]), { exact: true }).waitFor({ timeout: 5_000 })
    await h.page.locator("[data-action=confirm-safe-reset-plan]").click()
    assert.equal(await sentence.count(), 0)
    await h.page.locator("[data-action=apply-safe-reset]").click()
    await sentence.waitFor({ timeout: 5_000 })
  }
})
test("W2 mounted reset brings its answer, a refusal or the report, into view", async t => {
  for (const [answer, shown] of [
    [{ ok: false, error: "shutdown_incomplete" }, "shutdown_incomplete"],
    [null, String(CODEVALANCHE_LOCALE_BUNDLE_EN.messages["settings.restore.resetCompleted"])],
  ] as const) {
    const h = await openHarness("reset"); t.after(h.close)
    await h.page.setViewportSize({ width: 900, height: 420 })
    await h.page.evaluate(answer => {
      const bridge = (globalThis as unknown as { codevalancheDesktop: { safeReset: { preview: (paths: string[]) => Promise<{ plan: { targets: unknown[] } }>; apply: unknown } } }).codevalancheDesktop.safeReset
      const preview = bridge.preview
      bridge.preview = async paths => {
        const outcome = await preview(paths)
        outcome.plan.targets = Array.from({ length: 30 }, (_, index) => ({ path: `C:\\state\\${index}`, category: "cache", kind: "file", fingerprint: String(index) }))
        return outcome
      }
      if (answer) bridge.apply = async () => answer
    }, answer)
    await h.page.locator("[data-action=preview-safe-reset]").click()
    await h.page.locator("[data-action=confirm-safe-reset-plan]").click()
    await h.page.locator("[data-action=apply-safe-reset]").click()
    const text = h.page.getByText(shown)
    await text.waitFor({ timeout: 5_000 })
    assert.equal(await text.count(), 1)
    const box = await text.boundingBox()
    // The page scrolls by whole pixels.
    assert.ok(box && box.y > -1 && box.y + box.height < 421, `${shown} is off screen: ${scriptLiteral(box)}`)
  }
})
test("W2 mounted reset shows the new list when what it deletes changed, and applies it once confirmed", async t => {
  const h = await openHarness("reset"); t.after(h.close)
  await h.page.evaluate(() => {
    type Bridge = { preview: (paths: string[]) => Promise<{ plan: { planId: string; targets: unknown[] } }>; apply: (paths: string[], id: string) => Promise<unknown> }
    const bridge = (globalThis as unknown as { codevalancheDesktop: { safeReset: Bridge } }).codevalancheDesktop.safeReset
    const { preview, apply } = bridge
    let previews = 0
    bridge.preview = async paths => {
      const outcome = await preview(paths)
      previews += 1
      if (previews > 1) {
        outcome.plan.planId = "b".repeat(64)
        outcome.plan.targets.push({ path: "C:\\state\\pty-transcripts", category: "conversation_state", kind: "directory", fingerprint: "new" })
      }
      return outcome
    }
    bridge.apply = async (paths, id) => {
      const outcome = await apply(paths, id)
      return id === "b".repeat(64) ? outcome : { ok: false, error: "plan_confirmation_mismatch" }
    }
  })
  await h.page.locator("[data-action=preview-safe-reset]").click()
  await h.page.locator("[data-action=confirm-safe-reset-plan]").click()
  await h.page.locator("[data-action=apply-safe-reset]").click()
  await h.page.getByText(String(CODEVALANCHE_LOCALE_BUNDLE_EN.messages["settings.restore.planChanged"]), { exact: true }).waitFor({ timeout: 5_000 })
  assert.equal(await h.page.getByText("plan_confirmation_mismatch").count(), 0)
  assert.equal(await h.page.getByText("C:\\state\\pty-transcripts", { exact: true }).count(), 1)
  assert.equal(await h.page.locator("[data-action=confirm-safe-reset-plan]").isChecked(), false)
  await h.page.locator("[data-action=confirm-safe-reset-plan]").click()
  await h.page.locator("[data-action=apply-safe-reset]").click()
  await h.page.getByText(String(CODEVALANCHE_LOCALE_BUNDLE_EN.messages["settings.restore.resetCompleted"])).waitFor({ timeout: 5_000 })
})
test("W2 mounted reset stopped by a file in use names the file and does not say the app closes", async t => {
  const h = await openHarness("reset"); t.after(h.close)
  await h.page.evaluate(() => {
    const bridge = (globalThis as unknown as { codevalancheDesktop: { safeReset: { apply: unknown } } }).codevalancheDesktop.safeReset
    bridge.apply = async () => ({ ok: true, report: { schemaVersion: 1, planId: "a".repeat(64), completed: false, removed: [], preserved: [{ path: "C:\\state\\webview2", category: "settings", reason: "window_storage_preserved" }],
      refused: [{ path: "C:\\state\\settings.json", category: "settings", reason: "delete_failed:32" }] } })
  })
  await h.page.locator("[data-action=preview-safe-reset]").click()
  await h.page.locator("[data-action=confirm-safe-reset-plan]").click()
  await h.page.locator("[data-action=apply-safe-reset]").click()
  await h.page.getByText("Reset could not delete settings.json. Close other programs that may be using it, then reset again.", { exact: true }).waitFor({ timeout: 5_000 })
  assert.equal(await h.page.getByText("will close after", { exact: false }).count(), 0)
})
for (const changes of [false, true]) test(`W2 mounted reset says what it deleted${changes ? " when the open project changes while it runs" : ""}`, async t => {
  const h = await openHarness("reset"); t.after(h.close)
  await h.page.evaluate(() => {
    type Bridge = { apply: (paths: string[], id: string) => Promise<unknown> }
    const g = globalThis as unknown as { codevalancheDesktop: { safeReset: Bridge }; __finish: () => void }
    const bridge = g.codevalancheDesktop.safeReset, apply = bridge.apply
    bridge.apply = (paths, id) => new Promise(resolve => { g.__finish = () => resolve(apply(paths, id)) })
  })
  await h.page.locator("[data-action=preview-safe-reset]").click()
  await h.page.locator("[data-action=confirm-safe-reset-plan]").click()
  await h.page.locator("[data-action=apply-safe-reset]").click()
  if (changes) {
    await h.page.evaluate(() => (globalThis as unknown as { __changeProps: (next: object) => void }).__changeProps({ currentProjectPath: null, currentProjectName: null }))
    await h.page.locator("[data-action=preview-safe-reset]:disabled").waitFor()
  }
  await h.page.evaluate(() => (globalThis as unknown as { __finish: () => void }).__finish())
  await h.page.getByText(String(CODEVALANCHE_LOCALE_BUNDLE_EN.messages["settings.restore.resetCompleted"])).waitFor({ timeout: 5_000 })
})

for (const first of ["result", "project"] as const) test(`W2 mounted reset keeps its report when the result and a new project arrive together, ${first} first`, async t => {
  const h = await openHarness("reset"); t.after(h.close)
  await h.page.evaluate(() => {
    type Bridge = { apply: (paths: string[], id: string) => Promise<unknown> }
    const g = globalThis as unknown as { codevalancheDesktop: { safeReset: Bridge }; __finish: () => void }
    const bridge = g.codevalancheDesktop.safeReset, apply = bridge.apply
    bridge.apply = async (paths, id) => { const reply = await apply(paths, id); return new Promise(resolve => { g.__finish = () => resolve(reply) }) }
  })
  await h.page.locator("[data-action=preview-safe-reset]").click()
  await h.page.locator("[data-action=confirm-safe-reset-plan]").click()
  await h.page.locator("[data-action=apply-safe-reset]").click()
  await h.page.waitForFunction(() => "__finish" in globalThis)
  await h.page.evaluate(order => {
    const g = globalThis as unknown as { __finish: () => void; __changeProps: (next: object) => void }
    const change = () => g.__changeProps({ currentProjectPath: null, currentProjectName: null })
    if (order === "result") { g.__finish(); change() } else { change(); g.__finish() }
  }, first)
  // It must stay: a report cleared right after it was drawn is gone before anyone reads it.
  await h.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await h.page.getByText(String(CODEVALANCHE_LOCALE_BUNDLE_EN.messages["settings.restore.resetCompleted"])).count(), 1)
})
