import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import ts from "typescript"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { studioBundleRequire } from "../_helpers/studioBundleRequire.mts"
import { codevalancheRoutePath } from "../../lib/generated/contracts/workspace-routes/index.ts"

const root = path.resolve(import.meta.dirname, "../..")
const panelPath = "app/studio/_components/CodevalancheStudioBrowserPanel.tsx"
const helperPath = "app/studio/_components/codevalancheStudioBrowserFailureMessage.ts"
const raw = "Error: browserType.launch failed at /Users/private/work/driver.js:42\nC:\\private\\session.json token=secret <script>alert(1)</script>"
const english = (key: string, values: Record<string, unknown> = {}) => {
  const value = (CODEVALANCHE_STUDIO_MESSAGES_EN as Record<string, unknown>)[key]
  return typeof value === "string" ? value.replace(/\{(\w+)\}/g, (_, name) => String(values[name])) : key
}

function loadModule(relative: string, translate = english): Record<string, any> {
  const source = readFileSync(path.join(root, relative), "utf8")
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const record = { exports: {} as Record<string, any> }
  new Function("require", "module", "exports", compiled)((specifier: string) => {
    if (specifier.includes("codevalancheStudioLocalization")) return { translateCodevalancheStudio: translate }
    if (specifier === "./codevalancheStudioErrors.ts") return loadModule("app/studio/_components/codevalancheStudioErrors.ts", translate)
    if (relative.startsWith("lib/localization/bundles/")) return studioBundleRequire(specifier)
    // P07: the panel builds its addresses from the generated route catalog.
    if (specifier.endsWith("generated/contracts/workspace-routes/index.ts")) return loadModule("lib/generated/contracts/workspace-routes/index.ts")
    throw new Error(`Unexpected runtime dependency: ${specifier}`)
  }, record, record.exports)
  return record.exports
}

// Execute the actual panel handlers without mounting unrelated native surfaces.
// Only external I/O and React state setters are supplied by this harness.
function harness(overrides: Record<string, any> = {}) {
  const notices: Array<string | null> = []
  const capturing: boolean[] = []
  const attachments: unknown[] = []
  const rollbacks: string[] = []
  const saves: unknown[] = []
  const source = ts.createSourceFile(panelPath, readFileSync(path.join(root, panelPath), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const names = ["handleTakeScreenshot", "handleCaptureViewport", "handleNativeBrowserRefusal", "handleNativeHistory", "handleToggleFullUrl"]
  const functions: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text)) functions.push(node.getText(source))
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.equal(functions.length, names.length)
  const context = {
    studioT: english,
    ...(existsSync(path.join(root, helperPath)) ? loadModule(helperPath) : {}),
    activeBrowserUrl: "http://127.0.0.1:5173/",
    isActiveBrowserUrlLocal: true,
    isCapturingScreenshot: false,
    setBrowserNotice: (notice: string | null) => notices.push(notice),
    setIsCapturingScreenshot: (value: boolean) => capturing.push(value),
    fetch: async () => new Response(JSON.stringify({ error: raw }), { status: 500, headers: { "Content-Type": "application/json" } }),
    readCodevalancheStudioBrowserJson: (response: Response) => response.json(),
    ...loadModule("app/studio/_components/codevalancheStudioBrowserScreenshot.ts"),
    input: { selectedWorkspaceId: "workspace", previewState: { session: {} }, onSubmitPreviewEvidencePrompt: async (...args: unknown[]) => { attachments.push(args) } },
    isRefusedAgentChatPreviewEvidenceSubmission: () => false,
    readAgentChatPreviewEvidenceRefusalMessage: () => null,
    File,
    captureEligibility: { eligible: true },
    viewport: { selection: { kind: "desktop", orientation: "landscape" } },
    resolveCodevalanchePreviewViewportSize: () => ({ width: 1440, height: 960 }),
    buildCodevalanchePreviewCaptureEvidence: () => ({ launchId: "launch" }),
    isCodevalanchePreviewCaptureCurrent: () => true,
    previewLaunchKey: "launch",
    setCapture: () => assert.fail("a failed capture must not be offered for review"),
    tabsStateRef: { current: { activeTabId: "tab", tabs: [{ id: "tab", kind: "web" }] } },
    rollbackPendingTabNavigation: (id: string) => { rollbacks.push(id); return null },
    refusedTabRef: { current: null },
    activeTab: { id: "tab", kind: "web" },
    userBrowserBridge: { traverseHistory: async () => ({ ok: false, error: raw }) },
    nativeHistory: new Map([["tab", { canGoBack: true, canGoForward: true }]]),
    ...loadModule("lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"),
    browserSettings: { showFullUrl: false },
    fetchCodevalancheDesktopSettings: async () => settingsResult(false, raw),
    saveCodevalancheDesktopSettings: async (...args: unknown[]) => { saves.push(args); return settingsResult(false, raw) },
    normalizeCodevalancheDesktopBrowserSettings: (settings: unknown) => settings,
    setBrowserSettings: () => assert.fail("a failed settings write must not update the browser"),
    ...overrides,
  }
  // 27 Nov 2026: the panel asks its routes through requestCodevalancheRoute, which answers what fetch answers.
  Object.assign(context, { requestCodevalancheRoute: context.fetch })
  const compiled = ts.transpileModule(`${functions.join("\n")}\nreturn { ${names.join(",")} }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const handlers = new Function("codevalancheRoutePath", ...Object.keys(context), compiled)(codevalancheRoutePath, ...Object.values(context))
  return { ...handlers, notices, capturing, attachments, rollbacks, saves }
}

function settingsResult(ok: boolean, error: string | null) {
  return { ok, error, settings: { browser: { showFullUrl: false } }, providerReadiness: [], source: "file", settingsPath: "/private/settings.json", writable: true, revision: "revision-1" }
}

for (const handler of ["handleTakeScreenshot", "handleCaptureViewport"] as const) {
  test(`${handler}: raw screenshot response is replaced with a cause, recovery action and stable code`, async () => {
    const ui = harness()
    await ui[handler]()
    assert.match(ui.notices.at(-1)!, /^Check that the preview is available, then try again\. Screenshot could not be created\./)
    assert.match(ui.notices.at(-1)!, /\[CV-PREVIEW-00[12]\]$/)
    assert.doesNotMatch(ui.notices.at(-1)!, /browserType|private|driver\.js|token=|<script>/)
    assert.deepEqual(ui.capturing, [true, false])
    assert.deepEqual(ui.attachments, [])
  })

  test(`${handler}: network exceptions and invalid images never expose their messages`, async () => {
    for (const fetch of [
      async () => { throw new Error(raw) },
      async () => new Response("", { headers: { "Content-Type": "image/png" } }),
      async () => new Response("not a PNG", { headers: { "Content-Type": "text/private-secret" } }),
    ]) {
      const ui = harness({ fetch })
      await ui[handler]()
      assert.match(ui.notices.at(-1)!, /Check that the preview is available, then try again\./)
      assert.doesNotMatch(ui.notices.at(-1)!, /browserType|private|secret|image\/png|invalid PNG/)
      assert.deepEqual(ui.attachments, [])
      assert.equal(ui.capturing.at(-1), false)
    }
  })

  test(`${handler}: a launch refusal explains how to obtain a current capture`, async () => {
    const ui = harness({ fetch: async () => new Response(JSON.stringify({ error: raw, refusal: { code: "preview_launch_changed" } }), { status: 409 }) })
    await ui[handler]()
    assert.equal(ui.notices.at(-1), "Refresh the preview, then capture it again. The preview is not ready for this capture. [CV-PREVIEW-003]")
    assert.deepEqual(ui.attachments, [])
  })

  for (const [status, expected] of [
    [401, "Sign in, then try again. Sign-in is required to capture this page. [CV-PREVIEW-012]"],
    [403, "Request access, then try again. You do not have permission to capture this page. [CV-PREVIEW-013]"],
  ] as const) {
    test(`${handler}: HTTP ${status} explains the known capture refusal without exposing diagnostics`, async () => {
      const ui = harness({ fetch: async () => new Response(JSON.stringify({ error: raw }), { status, headers: { "Content-Type": "application/json" } }) })
      await ui[handler]()
      assert.equal(ui.notices.at(-1), expected)
      assert.doesNotMatch(ui.notices.at(-1), /browserType|private|driver\.js|token=|<script>/)
      assert.deepEqual(ui.capturing, [true, false])
      assert.deepEqual(ui.attachments, [])
    })
  }
}

test("viewport capture: a preview changed after image creation remains an actionable refusal", async () => {
  const ui = harness({
    fetch: async () => new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { headers: { "Content-Type": "image/png" } }),
    isCodevalanchePreviewCaptureCurrent: () => false,
  })
  await ui.handleCaptureViewport()
  assert.equal(ui.notices.at(-1), "Refresh the preview, then capture it again. The preview is not ready for this capture. [CV-PREVIEW-003]")
  assert.equal(ui.capturing.at(-1), false)
})

test("native navigation: an unknown failure is safe and still rolls back only the rejected tab", () => {
  const ui = harness()
  ui.handleNativeBrowserRefusal("tab", raw)
  assert.equal(ui.notices.at(-1), "Check the address and try again. The browser could not open this page. [CV-PREVIEW-004]")
  assert.deepEqual(ui.rollbacks, ["tab"])
  ui.handleNativeBrowserRefusal("background-tab", raw)
  assert.equal(ui.notices.length, 1)
})

test("native navigation: only exact known codes select specific recovery advice", () => {
  const cases = [
    ["user_browser_tab_not_found", "Reopen the page in a new tab. This browser tab is no longer available. [CV-PREVIEW-005]"],
    ["user_browser_url_denied", "Use an http or https address and try again. This address cannot be opened in the browser. [CV-PREVIEW-006]"],
    [`user_browser_url_denied: ${raw}`, "Check the address and try again. The browser could not open this page. [CV-PREVIEW-004]"],
  ]
  for (const [code, expected] of cases) {
    const ui = harness()
    ui.handleNativeBrowserRefusal("tab", code)
    assert.equal(ui.notices.at(-1), expected)
  }
})

test("native history: failed traversal does not interpolate a service error", async () => {
  const ui = harness()
  ui.handleNativeHistory("back")
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(ui.notices.at(-1), "Reload the page and try again. The browser could not move through this tab’s history. [CV-PREVIEW-007]")
  assert.doesNotMatch(ui.notices.at(-1), /private|driver|token|script/)
})

test("browser settings: a read failure is actionable and never displays the service error", async () => {
  const ui = harness()
  await ui.handleToggleFullUrl()
  assert.equal(ui.notices.at(-1), "Open Settings and try again. Browser settings could not be read. [CV-PREVIEW-008]")
  assert.deepEqual(ui.saves, [])
})

test("browser settings: a write failure leaves the setting unchanged and hides diagnostic text", async () => {
  const ui = harness({ fetchCodevalancheDesktopSettings: async () => settingsResult(true, null) })
  await ui.handleToggleFullUrl()
  assert.equal(ui.notices.at(-1), "Try the change again. Browser settings could not be saved. [CV-PREVIEW-009]")
  assert.equal(ui.saves.length, 1)
  assert.deepEqual(ui.saves[0], [{ browser: { showFullUrl: true } }, undefined, { expectedRevision: "revision-1" }])
})

test("browser settings: a known revision conflict explains how to retry without exposing its internal code", async () => {
  const ui = harness({
    fetchCodevalancheDesktopSettings: async () => settingsResult(true, null),
    saveCodevalancheDesktopSettings: async () => settingsResult(false, "settings_revision_conflict"),
  })
  await ui.handleToggleFullUrl()
  assert.equal(ui.notices.at(-1), "Reopen Settings, then try the change again. Browser settings changed before they could be saved. [CV-PREVIEW-010]")
})

test("the browser failure boundary localizes every branch in all 17 shipped languages", async () => {
  const cases = [
    ["screenshot", {}, "CV-PREVIEW-001"],
    ["screenshotSend", {}, "CV-PREVIEW-011"],
    ["viewport", {}, "CV-PREVIEW-002"],
    ["viewport", { status: 409 }, "CV-PREVIEW-003"],
    ["screenshot", { status: 401 }, "CV-PREVIEW-012"],
    ["viewport", { status: 403 }, "CV-PREVIEW-013"],
    ["navigation", { code: raw }, "CV-PREVIEW-004"],
    ["navigation", { code: "user_browser_tab_not_found" }, "CV-PREVIEW-005"],
    ["navigation", { code: "user_browser_url_denied" }, "CV-PREVIEW-006"],
    ["history", { code: raw }, "CV-PREVIEW-007"],
    ["settingsRead", {}, "CV-PREVIEW-008"],
    ["settingsSave", { code: raw }, "CV-PREVIEW-009"],
    ["settingsSave", { code: "settings_revision_conflict" }, "CV-PREVIEW-010"],
  ] as const
  const englishFormat = loadModule(helperPath).formatCodevalancheStudioBrowserFailure
  for (const locale of ["en", "ro", "de", "es", "fr", "ptBR", "it", "ru", "ta", "tr", "id", "vi", "hi", "ar", "ja", "ko", "zhHans", "zhHant"]) {
    const bundle = Object.values(await import(`../../lib/localization/bundles/${locale}Studio.ts`))[0] as Record<string, string>
    const format = loadModule(helperPath, (key) => {
      assert.equal(typeof bundle[key], "string", `${locale} must define ${key} without an English fallback`)
      assert.ok(bundle[key].trim().length > 0)
      assert.doesNotMatch(bundle[key], /\{\w+\}/)
      return bundle[key]
    }).formatCodevalancheStudioBrowserFailure
    for (const [operation, failure, code] of cases) {
      const notice = format(operation, failure)
      assert.ok(notice.endsWith(`[${code}]`))
      assert.doesNotMatch(notice, /studio\.browser|browserType|private|driver|token=|<script>|user_browser_|settings_revision_conflict/)
      if (locale !== "en") assert.notEqual(notice, englishFormat(operation, failure), `${locale} needs authored copy`)
    }
  }
})

test("successful screenshot submission still attaches the original PNG and reports success", async () => {
  const ui = harness({
    fetch: async () => new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { headers: { "Content-Type": "image/png" } }),
  })
  await ui.handleTakeScreenshot()
  assert.equal(ui.attachments.length, 1)
  const [prompt, files] = ui.attachments[0] as [string, File[]]
  assert.match(prompt, /URL: http:\/\/127\.0\.0\.1:5173\//)
  assert.equal(files[0].type, "image/png")
  assert.equal(files[0].size, 8)
  assert.equal(ui.notices.at(-1), "Screenshot sent to the conversation.")
  assert.equal(ui.capturing.at(-1), false)
})

test("a rejected screenshot submission reports a send failure without exposing its exception", async () => {
  const ui = harness({
    fetch: async () => new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { headers: { "Content-Type": "image/png" } }),
    input: { selectedWorkspaceId: "workspace", onSubmitPreviewEvidencePrompt: async () => { throw new Error(raw) } },
  })
  await ui.handleTakeScreenshot()
  assert.equal(ui.notices.at(-1), "Check the conversation, then try again. The screenshot could not be sent to the conversation. [CV-PREVIEW-011]")
  assert.equal(ui.capturing.at(-1), false)
})

test("check-the-address is answered by the page the tab opens, not by the one it went back to", () => {
  const { codevalancheStudioBrowserNoticeAfterPageLoad: after, formatCodevalancheStudioBrowserFailure: format } = loadModule(helperPath)
  const notice = format("navigation")
  const refused = { tabId: "tab", backTo: "https://before.example/" }
  assert.equal(after(notice, refused, { tabId: "tab", url: "https://before.example/" }), notice)
  assert.equal(after(notice, refused, { tabId: "other", url: "http://127.0.0.1:5173/" }), notice)
  assert.equal(after(notice, refused, { tabId: "tab", url: "http://127.0.0.1:5173/" }), null)
  assert.equal(after(notice, { tabId: "tab", backTo: null }, { tabId: "tab", url: "http://127.0.0.1:5173/" }), null)
  assert.equal(after("Download refused.", { tabId: "tab", backTo: null }, { tabId: "tab", url: "http://127.0.0.1:5173/" }), "Download refused.")
})
