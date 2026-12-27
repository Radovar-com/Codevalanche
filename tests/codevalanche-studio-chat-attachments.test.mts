import assert from "node:assert/strict"
import { createRequire } from "node:module"
import path from "node:path"
import fs from "node:fs/promises"
import os from "node:os"
import { createServer } from "node:http"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "./helpers/readCodevalancheStudioChatPanelSource.mts"

import {
  buildStudioLargePasteRecoveryPrompt,
  buildStoredChatAttachmentPreviewUrl,
  isInlineTextStudioChatDocumentMimeType,
  formatUnsupportedStudioChatAttachmentMessage,
  resolveStudioChatAttachmentMimeType,
  STUDIO_CHAT_ATTACHMENT_EXTENSION_MIME_TYPES,
  STUDIO_CHAT_TEXT_ATTACHMENT_PROMPT_PREVIEW_MAX_CHARS,
} from "../app/studio/_components/containers/studioChatAttachmentModel.ts"
import {
  detectStudioSmartLargePaste,
  STUDIO_SMART_LARGE_PASTE_MIN_CHARS,
} from "../app/studio/_components/smartLargePaste.ts"
import {
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_EXTENSIONS,
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_TYPES,
} from "../lib/codevalanche/workspace/workspaceChatAttachments.ts"
import {
  createInitialStudioState,
  selectStudioChatState,
  studioReducer,
  type StudioChatPendingAttachment,
} from "../app/studio/_state/studioReducer.ts"
import { selectAgentChatRunRoute } from "../app/studio/_components/containers/agentChatRunRouteSelection.ts"
import { supportsStudioChatAttachmentsModel } from "../app/studio/_components/containers/studioChatModelRouting.ts"
import { supportsTextModelMultipartInput } from "../lib/ai/textModels.ts"
import { resolveTextModelCapabilityProfile } from "../lib/ai/providers/capabilities.ts"
// Lot E — E1 (R2 Phase 0): container slices found by name.
import { sliceSourceFunction } from "./helpers/agentChatContainerSources.mts"
import { codevalancheNativeButtonModuleMap } from "./_helpers/codevalancheNativeButtonModuleMap.mts"
import { loadCodevalancheIconDefinitions } from "./_helpers/codevalancheIconDefinitions.mts"
import { codevalancheRoutePath } from "../lib/generated/contracts/workspace-routes/index.ts"
import { localizeStudioChatAttachmentError } from "../app/studio/_components/containers/studioChatAttachmentRejection.ts"
import ts from "typescript"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "./helpers/localizedTexts.mts"

test("mounted attachment preview obscures the native browser and restores nested modal visibility", async () => {
  // Reuse the existing mounted-test webpack runtime, compiling the actual
  // preview, shared controls, focus hook and native visibility observer.
  // The observer callback is the native visibility boundary; no child window,
  // native bridge, PDF renderer or live application is launched by this case.
  const sharedModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES || path.resolve("node_modules")
  const sharedRequire = createRequire(path.join(sharedModules, "preview-layer-mounted.cjs"))
  const { chromium } = sharedRequire("playwright") as typeof import("playwright")
  const webpack = sharedRequire("next/dist/compiled/webpack/webpack") as {
    webpack: (options: unknown, callback: (error: Error | null, stats: { hasErrors: () => boolean; toString: () => string }) => void) => void
  }
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-preview-layer-"))
  const server = createServer(async (request, response) => {
    // bundle.js, plus the locale chunks webpack splits out of the Studio
    // translator's lazy bundle loading (the preview speaks through it, #84).
    const script = /^\/([\w.-]+\.js)$/u.exec(request.url ?? "")?.[1]
    if (script) {
      response.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
      response.end(await fs.readFile(path.join(scratch, script)))
      return
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    response.end('<!doctype html><div id="native-surface"></div><div id="root"></div><script src="/bundle.js"></script>')
  })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null
  try {
    const loader = path.join(scratch, "typescript-loader.cjs")
    await fs.writeFile(loader, `const ts = require(${JSON.stringify(sharedRequire.resolve("typescript"))}); module.exports = function(source) { return ts.transpileModule(source, { fileName: this.resourcePath, compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2017, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText; };`)
    await fs.writeFile(path.join(scratch, "entry.js"), `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { CodevalancheStudioChatAttachmentPreviewDialog as Preview } from '@/app/studio/_components/CodevalancheStudioChatAttachmentPreviewDialog';
      import { Dialog, DialogOverlay } from '@/components/ui/dialog';
      import { observeCodevalancheUserBrowserSurfaceObscured } from '@/lib/codevalanche/browser/codevalancheUserBrowserContracts';
      const observations = [];
      const stopObserver = observeCodevalancheUserBrowserSurfaceObscured({
        surface: document.getElementById('native-surface'), document,
        createMutationObserver: callback => new MutationObserver(callback),
        onChange: obscured => observations.push(obscured),
      });
      const attachments = {
        text: { fileName: 'layer.txt', kind: 'document', mimeType: 'text/plain', sizeBytes: 50, previewUrl: '/stored-attachment', previewText: 'TXT layer marker <script>window.__unsafePreview = true</script>' },
        svg: { fileName: 'layer.svg', kind: 'document', mimeType: 'image/svg+xml', sizeBytes: 50, previewUrl: 'about:blank', previewText: null },
        image: { fileName: 'layer.gif', kind: 'image', mimeType: 'image/gif', sizeBytes: 50, previewUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', previewText: null },
      };
      function App() {
        const [attachment, setAttachment] = React.useState(null);
        const [outer, setOuter] = React.useState(false);
        const [zoom, setZoom] = React.useState(1);
        window.__previewLayerFixture = { observations, outer: setOuter, stopObserver };
        return React.createElement(React.Fragment, null,
          React.createElement('button', { id: 'open-text', onClick: () => setAttachment(attachments.text) }, 'Open text'),
          React.createElement('button', { id: 'open-svg', onClick: () => setAttachment(attachments.svg) }, 'Open SVG'),
          React.createElement('button', { id: 'open-image', onClick: () => setAttachment(attachments.image) }, 'Open image'),
          outer ? React.createElement(Dialog, { open: true }, React.createElement(DialogOverlay, { asChild: true }, React.createElement('div', { id: 'other-modal' }, 'Other modal'))) : null,
          attachment ? React.createElement(Preview, { attachment, zoom, zoomPercent: Math.round(zoom * 100), onClose: () => setAttachment(null), onAdjustZoom: delta => setZoom(value => value + delta) }) : null);
      }
      createRoot(document.getElementById('root')).render(React.createElement(React.StrictMode, null, React.createElement(App)));
    `)
    await new Promise<void>((resolve, reject) => webpack.webpack({
      mode: "development", devtool: false, target: "web", entry: path.join(scratch, "entry.js"),
      output: { path: scratch, filename: "bundle.js" },
      resolve: { alias: { "@": process.cwd() }, extensions: [".tsx", ".ts", ".js"], modules: [sharedModules, "node_modules"] },
      module: { rules: [{ test: /\.tsx?$/, exclude: /node_modules/, use: { loader } }] },
    }, (error, stats) => error || stats.hasErrors() ? reject(error || new Error(stats.toString())) : resolve()))
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
    const address = server.address()
    assert.ok(address && typeof address === "object")
    // No GPU: decoding the image fixture otherwise makes the GPU driver write its
    // shader cache under the (sandboxed) home, which the isolation pin reports.
    browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    page.on("pageerror", (error) => { errors.push(error.message) })
    await page.goto(`http://127.0.0.1:${address.port}/`)
    await page.locator("#open-text").click()
    await page.getByRole("dialog", { name: "Preview layer.txt" }).waitFor()
    assert.deepEqual(errors, [], "the mounted production modules must initialize before the visibility assertion")
    const locked = await page.waitForFunction(() => document.body.hasAttribute("data-scroll-locked"), undefined, { timeout: 2000 }).then(() => true, () => false)
    assert.equal(locked, true, "the actual attachment preview must publish the existing shared modal lock")
    await page.waitForFunction(() => (window as unknown as { __previewLayerFixture: { observations: boolean[] } }).__previewLayerFixture.observations.at(-1) === true)
    const previewClasses = await page.getByRole("dialog").getAttribute("class")
    // Astra 111: the overlay's z-[80] is now the semantic layer token (app/design-tokens.css: 80).
    assert.ok(previewClasses?.includes("z-[var(--cv-layer-attachment-backdrop)]") && previewClasses.includes("bg-black/85"), "the shared overlay must preserve the existing fullscreen preview styling")
    assert.equal(await page.locator("pre").textContent(), "TXT layer marker <script>window.__unsafePreview = true</script>")
    assert.equal(await page.evaluate(() => (window as unknown as { __unsafePreview?: boolean }).__unsafePreview), undefined)
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Download layer.txt")
    await page.keyboard.press("Tab")
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Close attachment preview")
    await page.keyboard.press("Shift+Tab")
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Download layer.txt")
    // f6059f4e8 (UI review lot 15): zoom is offered for images only, so the
    // text preview's last tabbable is its scrollable text body, and the trap
    // still wraps both ways.
    await page.keyboard.press("Shift+Tab")
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), "PRE")
    await page.keyboard.press("Tab")
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Download layer.txt")
    assert.equal(await page.getByRole("button", { name: "Zoom in", exact: true }).count(), 0, "a text document offers no inert zoom control")
    await page.keyboard.press("Escape")
    await page.getByRole("dialog").waitFor({ state: "detached" })
    await page.waitForFunction(() => !document.body.hasAttribute("data-scroll-locked"))
    await page.waitForFunction(() => document.activeElement?.id === "open-text")
    assert.equal(await page.evaluate(() => document.activeElement?.id), "open-text", "the existing focus hook restores the opener")

    await page.locator("#open-image").click()
    await page.getByRole("dialog", { name: "Preview layer.gif" }).waitFor()
    await page.waitForFunction(() => document.body.hasAttribute("data-scroll-locked"))
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Download layer.gif")
    await page.keyboard.press("Shift+Tab")
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Zoom in")
    await page.keyboard.press("Tab")
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Download layer.gif")
    await page.getByRole("button", { name: "Zoom in", exact: true }).click()
    assert.ok(await page.getByRole("dialog").textContent().then((text) => text?.includes("125%")))
    await page.keyboard.press("Escape")
    await page.getByRole("dialog").waitFor({ state: "detached" })
    await page.waitForFunction(() => !document.body.hasAttribute("data-scroll-locked"))
    await page.waitForFunction(() => document.activeElement?.id === "open-image")
    assert.equal(await page.evaluate(() => document.activeElement?.id), "open-image", "the existing focus hook restores the opener")

    await page.locator("#open-svg").click()
    await page.getByRole("dialog", { name: "Preview layer.svg" }).waitFor()
    await page.waitForFunction(() => document.body.hasAttribute("data-scroll-locked"))
    assert.equal(await page.locator("iframe").count(), 0, "SVG is decoded as an image, never a document")
    assert.equal(await page.getByRole("img", {name:"layer.svg"}).count(), 1)
    await page.evaluate(() => (window as unknown as { __previewLayerFixture: { outer: (value: boolean) => void } }).__previewLayerFixture.outer(true))
    await page.waitForFunction(() => document.body.getAttribute("data-scroll-locked") === "2")
    await page.getByRole("button", { name: "Close attachment preview", exact: true }).click()
    await page.getByRole("dialog").waitFor({ state: "detached" })
    assert.equal(await page.locator("body").getAttribute("data-scroll-locked"), "1", "closing preview must retain the other modal's lock")
    assert.equal(await page.evaluate(() => (window as unknown as { __previewLayerFixture: { observations: boolean[] } }).__previewLayerFixture.observations.at(-1)), true)
    await page.evaluate(() => (window as unknown as { __previewLayerFixture: { outer: (value: boolean) => void } }).__previewLayerFixture.outer(false))
    await page.waitForFunction(() => !document.body.hasAttribute("data-scroll-locked"))
    await page.waitForFunction(() => (window as unknown as { __previewLayerFixture: { observations: boolean[] } }).__previewLayerFixture.observations.at(-1) === false)
    assert.deepEqual(errors, [])
    await page.evaluate(() => (window as unknown as { __previewLayerFixture: { stopObserver: () => void } }).__previewLayerFixture.stopObserver())
  } finally {
    await browser?.close()
    if (server.listening) { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) }
    const resolvedScratch = path.resolve(scratch)
    assert.ok(resolvedScratch.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolvedScratch).startsWith("codevalanche-preview-layer-"))
    await fs.rm(resolvedScratch, { recursive: true, force: true })
  }
})

test("ready documents preview through the authorized route and text renders without a blob frame", async () => {
  const hookFile = "app/studio/_components/containers/useStudioChatAttachments.ts"
  const hookTree = ts.createSourceFile(hookFile, await fs.readFile(hookFile, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  let uploadSource = ""
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "uploadPreparedChatAttachmentFile") uploadSource = node.getText(hookTree)
    ts.forEachChild(node, visit)
  }
  visit(hookTree)
  assert.ok(uploadSource, "the production upload transition must own the ready preview")
  const uploadCode = ts.transpileModule(uploadSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const revoked: string[] = []
  const uploaded: Array<{ kind: "image" | "document"; previewUrl: string | null; previewText: string | null }> = []
  for (const [kind, mimeType, fileName, blobUrl, previewText] of [
    ["document", "text/plain", "qa.txt", "blob:http://127.65.218.116:49314/text", "Hello <script>alert(1)</script>"],
    ["document", "application/pdf", "qa.pdf", "blob:http://127.65.218.116:49314/pdf", null],
    ["image", "image/png", "qa.png", "blob:http://127.65.218.116:49314/image", null],
  ] as const) {
    let state = createInitialStudioState({ previewSession: null, attachmentBatchId: "cab_preview" })
    let composerAttachments: StudioChatPendingAttachment[] = []
    const input = {
      workspaceId: "workspace", conversationKey: "workspace:draft-new",
      getAttachmentInputs: () => ({ attachmentBatchId: "cab_preview" }),
      dispatch: (action: Parameters<typeof studioReducer>[1]) => { state = studioReducer(state, action) },
      updateActiveComposerDraftAttachments: (update: (items: StudioChatPendingAttachment[]) => StudioChatPendingAttachment[]) => {
        composerAttachments = update(composerAttachments)
      },
      setError: (message: string) => assert.fail(message),
    }
    const attachmentId = `att_${kind}_${fileName}`
    const bindings = {
      input,
      homeOf: () => input,
      homesRef: { current: new Map() },
      removedInBatch: () => ({ attachmentIds: new Set<string>() }),
      removedInBatchRef: { current: new Map() },
      uploadWorkspaceAttachment: (await import("../lib/agent/codevalancheWorkspaceAttachments.ts")).uploadWorkspaceAttachment,
      localizeStudioChatAttachmentError,
      requestRouteWithin: async (route: string, init: RequestInit) => {
        assert.equal(route, "/api/codevalanche/workspaces/workspace/chat-attachments")
        assert.equal(init.method, "POST")
        const optimistic = selectStudioChatState(state).pendingChatAttachments[0]
        assert.equal(optimistic?.previewUrl, kind === "document" ? null : blobUrl,
          "an uploading document never offers a blocked blob frame")
        return { ok: true, json: async () => ({ attachment: {
          id: attachmentId, batchId: "cab_preview", fileName, mimeType, sizeBytes: 42, kind,
        } }) }
      },
      URL: { revokeObjectURL: (url: string) => { revoked.push(url) } },
      buildStoredChatAttachmentPreviewUrl,
    }
    const upload = new Function(...Object.keys(bindings), `${uploadCode}; return uploadPreparedChatAttachmentFile`)(...Object.values(bindings))
    await upload({ name: fileName }, {
      fileName, mimeType, sizeBytes: 42, kind, contentBase64: "dGVzdA==", previewUrl: blobUrl, previewText,
    })
    const ready = selectStudioChatState(state).pendingChatAttachments[0]
    assert.equal(ready?.status, "ready")
    assert.equal(composerAttachments[0]?.previewUrl, ready?.previewUrl, "the chip and composer draft agree")
    uploaded.push({ kind, previewUrl: ready?.previewUrl ?? null, previewText: ready?.previewText ?? null })
    if (kind === "document") {
      assert.equal(ready?.previewUrl, buildStoredChatAttachmentPreviewUrl("workspace", attachmentId))
      assert.ok(revoked.includes(blobUrl), "the unused document blob is released after ready")
    } else {
      assert.equal(ready?.previewUrl, blobUrl, "image <img> previews keep their live object URL")
      assert.equal(revoked.includes(blobUrl), false)
    }
  }

  const dialogFile = "app/studio/_components/CodevalancheStudioChatAttachmentPreviewDialog.tsx"
  const dialogCode = ts.transpileModule(await fs.readFile(dialogFile, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
  const requireFromShared = createRequire(path.join(process.env.CODEVALANCHE_SHARED_NODE_MODULES || path.resolve("node_modules"), "package.json"))
  const React = requireFromShared("react") as typeof import("react")
  const { renderToStaticMarkup } = requireFromShared("react-dom/server") as typeof import("react-dom/server")
  const renderCompile = async (file: string) => ts.transpileModule(await fs.readFile(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2017, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText
  const utilsExports: Record<string, unknown> = {}
  new Function("require", "exports", await renderCompile("lib/utils.ts"))(requireFromShared, utilsExports)
  // The shared dialog composes the motion ref (a10c5b308), the native Button
  // and the shared modal chrome (bc8ea0e07); the preview's header actions are
  // native Buttons too (f6059f4e8). Those repo modules are compiled for real,
  // packages load from the shared node_modules.
  const repoModuleSources: Record<string, string> = {
    ...Object.fromEntries(Object.entries(await codevalancheNativeButtonModuleMap()).filter(([specifier]) => specifier.startsWith("@/"))),
    "./dialog-focus": await renderCompile("components/ui/dialog-focus.ts"),
    "@/lib/ui/overlay-stack": await renderCompile("lib/ui/overlay-stack.ts"),
    "@/hooks/use-surface-motion-ref": await renderCompile("hooks/use-surface-motion-ref.ts"),
    "@/lib/ui/dialog-styles": await renderCompile("lib/ui/dialog-styles.ts"),
    "@/components/ui/dialog": await renderCompile("components/ui/dialog.tsx"),
  }
  const studioLocalization = await import("../lib/localization/codevalancheStudioLocalization.ts")
  const icons = loadCodevalancheIconDefinitions()
  const repoModuleExports = new Map<string, unknown>([
    ["@/lib/utils", utilsExports],
    ["@/components/ui/icons", icons],
    ["@/lib/localization/codevalancheStudioLocalization", studioLocalization],
  ])
  const requireRepoModule = (specifier: string): unknown => {
    if (repoModuleExports.has(specifier)) return repoModuleExports.get(specifier)
    const source = repoModuleSources[specifier]
    if (source === undefined) return requireFromShared(specifier)
    const exports: Record<string, unknown> = {}
    repoModuleExports.set(specifier, exports)
    new Function("require", "exports", source)(requireRepoModule, exports)
    return exports
  }
  const sharedDialogExports = requireRepoModule("@/components/ui/dialog") as Record<string, unknown>
  const routeRequest = await import("../lib/client-runtime/codevalancheRouteRequest.ts")
  const dialogExports: Record<string, (...args: unknown[]) => unknown> = {}
  const requireDialog = (specifier: string): unknown => {
    if (specifier === "react" || specifier === "react/jsx-runtime") return requireFromShared(specifier)
    if (specifier === "@/components/ui/dialog") return sharedDialogExports
    if (specifier === "@/components/ui/icons") return icons
    if (specifier === "@/components/ui/button") return requireRepoModule(specifier)
    if (specifier === "./codevalancheStudioChatPanelModel") return {
      ATTACHMENT_PREVIEW_MAX_ZOOM: 3, ATTACHMENT_PREVIEW_MIN_ZOOM: 0.5, ATTACHMENT_PREVIEW_ZOOM_STEP: 0.25,
    }
    if (specifier === "./containers/studioChatAttachmentModel") return { isInlineTextStudioChatDocumentMimeType }
    if (specifier === "./codevalancheStudioModalDialogFocus") return {
      useCodevalancheModalDialogFocus: () => ({ dialogRef: null, onKeyDown: () => {} }),
    }
    // The preview's own words come from the Studio bundle (live register #84); the real translator, English reader.
    if (specifier === "@/lib/localization/codevalancheStudioLocalization.ts" || specifier === "@/lib/localization/codevalancheStudioLocalization") return studioLocalization
    if (specifier === "../../../lib/client-runtime/codevalancheRouteRequest.ts") return routeRequest
    if (specifier === "./codevalancheStudioErrors.ts") {
      const code = ts.transpileModule(requireFromShared("node:fs").readFileSync(path.resolve("app/studio/_components/codevalancheStudioErrors.ts"), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
      const result = {}; new Function("require", "exports", code)(requireDialog, result); return result
    }
    if (specifier === "./CodevalancheStudioPdfPreview") {
      const code = ts.transpileModule(requireFromShared("node:fs").readFileSync(path.resolve("app/studio/_components/CodevalancheStudioPdfPreview.tsx"),"utf8"), {compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText.replaceAll("import.meta.url",JSON.stringify(import.meta.url))
      const result = {};new Function("require","exports",code)(requireDialog,result);return result
    }
    throw new Error(`Unexpected dialog dependency: ${specifier}`)
  }
  new Function("require", "exports", dialogCode)(requireDialog, dialogExports)
  const Dialog = dialogExports.CodevalancheStudioChatAttachmentPreviewDialog
  assert.ok(Dialog)
  const render = (attachment: typeof uploaded[number] & { fileName: string; mimeType: string }) =>
    renderToStaticMarkup(React.createElement(Dialog as React.ComponentType<any>, {
      attachment: { ...attachment, sizeBytes: 42 }, zoom: 1, zoomPercent: 100,
      onClose: () => {}, onAdjustZoom: () => {},
    }))
  const textHtml = render({ ...uploaded[0]!, fileName: "qa.txt", mimeType: "text/plain" })
  assert.match(textHtml, /Hello &lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.doesNotMatch(textHtml, /<iframe\b/, "text is React-escaped rather than framed")
  const pdfHtml = render({ ...uploaded[1]!, fileName: "qa.pdf", mimeType: "application/pdf" })
  // Explicit limited-availability contract: PDF remains ready/downloadable,
  // while native rendering is unavailable under the existing strict sandbox.
  // The former PDF-frame expectation becomes an honest notice; the strict
  // Runtime PDF pixels are exercised with the official library by test:chat-media.
  assert.match(pdfHtml, /Loading PDF preview/);assert.match(pdfHtml, /<canvas\b/)
  assert.doesNotMatch(pdfHtml, /<iframe\b/, "a PDF preview never navigates a document frame")
  assert.match(pdfHtml, /download="qa.pdf"/)
  assert.match(pdfHtml, /aria-label="Download qa.pdf"/)
  assert.doesNotMatch(pdfHtml, /aria-label="Zoom (?:in|out)"/, "PDF has no ineffective zoom controls")
  assert.match(pdfHtml, /chat-attachments\?attachmentId=att_document_qa.pdf/)
  const svgHtml = render({ ...uploaded[1]!, fileName: "qa.svg", mimeType: "image/svg+xml",
    previewUrl: buildStoredChatAttachmentPreviewUrl("workspace", "att_document_qa.svg") })
  assert.match(svgHtml, /<img\b/)
  assert.doesNotMatch(svgHtml, /<iframe\b/)
  // f6059f4e8 (UI review lot 15): zoom only scales an <img>, so a framed or
  // inline document offers no zoom control that would do nothing.
  assert.doesNotMatch(svgHtml, /aria-label="Zoom (?:in|out)"/, "SVG documents have no ineffective zoom controls")
  assert.doesNotMatch(svgHtml, /PDF preview is unavailable/)
  const imageHtml = render({ ...uploaded[2]!, fileName: "qa.png", mimeType: "image/png" })
  assert.match(imageHtml, /<img\b/)
  assert.doesNotMatch(imageHtml, /<iframe\b/)
  assert.match(imageHtml, /aria-label="Zoom in"/)
  assert.doesNotMatch(textHtml, /aria-label="Zoom (?:in|out)"/, "inline text has no ineffective zoom controls")
})

const CODE_AND_DATA_EXTENSIONS = [
  ".yaml",
  ".yml",
  ".xml",
  ".csv",
  ".log",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".css",
  ".html",
  ".sql",
  ".toml",
] as const

async function loadSubmittedAttachmentBatchLifecycleDecision() {
  const sourcePath = path.resolve("app/studio/_components/containers/agentChatSubmittedDraftLifecycleOwner.ts")
  const source = await fs.readFile(sourcePath, "utf8")
  const sharedNodeModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES || path.resolve("node_modules")
  const requireFromShared = createRequire(path.join(sharedNodeModules, "package.json"))
  const ts = requireFromShared("typescript") as typeof import("typescript")
  const sourceFile = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const declaration = sourceFile.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "resolveAgentChatSubmittedAttachmentBatchLifecycle")
  assert.ok(declaration, "AgentChatContainer exports the exact-batch lifecycle decision")
  const compiled = ts.transpileModule(declaration.getText(sourceFile), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const loaded = { exports: {} as Record<string, unknown> }
  Function("exports", "module", compiled)(loaded.exports, loaded)
  return loaded.exports.resolveAgentChatSubmittedAttachmentBatchLifecycle as (input: {
    outcome: "failed" | "settled"
    submittedBatchId: string
    submittedAttachments: Array<{ localId: string }>
    currentBatchId: string
    currentAttachments: Array<{ localId: string }>
    nextBatchId: string
  }) => { attachmentBatchId: string; attachments: Array<{ localId: string }> }
}

async function loadSubmittedDraftFailureLifecycleDecision() {
  const sourcePath = path.resolve("app/studio/_components/containers/agentChatSubmittedDraftLifecycleOwner.ts")
  const source = await fs.readFile(sourcePath, "utf8")
  const sharedNodeModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES || path.resolve("node_modules")
  const requireFromShared = createRequire(path.join(sharedNodeModules, "package.json"))
  const ts = requireFromShared("typescript") as typeof import("typescript")
  const sourceFile = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const declaration = sourceFile.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "resolveAgentChatSubmittedDraftFailureLifecycle")
  assert.ok(declaration, "AgentChatContainer exports the submitted-draft failure lifecycle decision")
  const compiled = ts.transpileModule(declaration.getText(sourceFile), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const loaded = { exports: {} as Record<string, unknown> }
  Function("exports", "module", compiled)(loaded.exports, loaded)
  return loaded.exports.resolveAgentChatSubmittedDraftFailureLifecycle as (input: Record<string, unknown>) => unknown
}

test("failed older submission preserves the entire newer composer draft", async () => {
  const decide = await loadSubmittedDraftFailureLifecycleDecision()
  const containerSource = await fs.readFile(
    "app/studio/_components/containers/agentChatSubmittedDraftLifecycleOwner.ts",
    "utf8",
  )
  // Lot E — E1 (R2 Phase 0): the function itself, found by name. Its end anchor
  // was the next function (`markQueuedClaimStarted`), which R2 moves out.
  const restoreSource = sliceSourceFunction(containerSource, "restoreSubmittedDraftToComposer")
  assert.ok(restoreSource.length > 0, "container restore lifecycle is present")
  // A message the person left before it failed is held by nobody else, so it stands beside
  // the newer words as its own bubble (mounted tests: codevalanche-new-task-send-target). Any other failure
  // still leaves the newer draft untouched, before anything is dispatched.
  const preserveGuardIndex = restoreSource.search(
    /if \(failureLifecycle\.kind === "preserve-current"\) \{\s*if \(!runContext\.presentationReleased \|\| retryAdmittedRunId\) return "kept-newer"/,
  )
  const firstRestoreDispatchIndex = restoreSource.indexOf("dispatchChatActionForConversation")
  assert.ok(
    preserveGuardIndex >= 0 &&
      firstRestoreDispatchIndex >= 0 &&
      preserveGuardIndex < firstRestoreDispatchIndex,
    "the container preserves an advanced draft before dispatching any restore mutation",
  )
  const newerDraft = {
    prompt: "new prompt",
    composer: {
      body: "new prompt",
      pendingAdmissionKey: "admission-new",
      orchestrationRequested: true,
      attachmentBatchId: "batch-new",
      attachments: [{ localId: "attachment-new" }],
    },
  }

  assert.deepEqual(decide({
    submittedDraftId: "admission-old",
    submittedPrompt: "old prompt",
    submittedBatchId: "batch-old",
    submittedAttachments: [{ localId: "attachment-old" }],
    current: newerDraft,
  }), {
    kind: "preserve-current",
    state: newerDraft,
  }, "prompt, admission identity, attachments, and batch survive together")

  const intentionallyClearedComposer = {
    prompt: "",
    composer: {
      body: "",
      attachmentBatchId: "batch-old",
      attachments: [],
    },
  }
  const clearedSubmission = {
    submittedDraftId: "admission-old",
    submittedPrompt: "submitted prompt",
    submittedBatchId: "batch-old",
    submittedAttachments: [],
    current: intentionallyClearedComposer,
  }
  assert.deepEqual(
    decide(clearedSubmission),
    { kind: "restore-submitted" },
    "a submit-owned clear may restore its exact captured draft",
  )
})

test("a newer admission key preserves the composer even when text and attachments match", async () => {
  const decide = await loadSubmittedDraftFailureLifecycleDecision()
  const current = {
    prompt: "same prompt",
    composer: {
      body: "same prompt",
      pendingAdmissionKey: "admission-new",
      attachmentBatchId: "batch-same",
      attachments: [{ localId: "attachment-same" }],
    },
  }
  assert.deepEqual(decide({
    submittedDraftId: "admission-old",
    submittedPrompt: "same prompt",
    submittedBatchId: "batch-same",
    submittedAttachments: [{ localId: "attachment-same" }],
    current,
  }), { kind: "preserve-current", state: current })
})

test("submitted attachment lifecycle restores or clears only its exact batch", async () => {
  const decide = await loadSubmittedAttachmentBatchLifecycleDecision()
  const submitted = [{ localId: "submitted-a" }, { localId: "submitted-b" }]

  assert.deepEqual(decide({
    outcome: "failed",
    submittedBatchId: "batch-submitted",
    submittedAttachments: submitted,
    currentBatchId: "batch-submitted",
    currentAttachments: [],
    nextBatchId: "batch-next",
  }), {
    attachmentBatchId: "batch-submitted",
    attachments: submitted,
  }, "a failed send restores the captured submitted batch")

  const newer = [{ localId: "newer-a" }]
  assert.deepEqual(decide({
    outcome: "failed",
    submittedBatchId: "batch-submitted",
    submittedAttachments: submitted,
    currentBatchId: "batch-newer",
    currentAttachments: newer,
    nextBatchId: "batch-next",
  }), {
    attachmentBatchId: "batch-newer",
    attachments: newer,
  }, "a failed older send cannot overwrite a newer draft batch")

  assert.deepEqual(decide({
    outcome: "settled",
    submittedBatchId: "batch-submitted",
    submittedAttachments: submitted,
    currentBatchId: "batch-submitted",
    currentAttachments: submitted,
    nextBatchId: "batch-next",
  }), {
    attachmentBatchId: "batch-next",
    attachments: [],
  }, "an accepted run clears the exact submitted batch")

  assert.deepEqual(decide({
    outcome: "settled",
    submittedBatchId: "batch-submitted",
    submittedAttachments: submitted,
    currentBatchId: "batch-newer",
    currentAttachments: [submitted[0]!, ...newer],
    nextBatchId: "batch-next",
  }), {
    attachmentBatchId: "batch-newer",
    attachments: newer,
  }, "finalization removes submitted ids without replacing a newer batch id")
})

test("code and data files resolve to safe textual attachments with names preserved", () => {
  for (const extension of CODE_AND_DATA_EXTENSIONS) {
    const file = new File(["const codevalanche = true\n"], `sample${extension}`, { type: "" })
    assert.equal(
      resolveStudioChatAttachmentMimeType(file),
      "text/plain",
      `${extension} maps to the safe textual transport type`,
    )
  }

  // Browsers report hostile or exotic MIME types for source files (.ts is
  // "video/mp2t"); the extension allowlist must still win.
  const tsWithBrowserMime = new File(["export {}\n"], "app.ts", { type: "video/mp2t" })
  assert.equal(resolveStudioChatAttachmentMimeType(tsWithBrowserMime), "text/plain")
  const csvWithBrowserMime = new File(["a,b\n1,2\n"], "data.csv", { type: "text/csv" })
  assert.equal(resolveStudioChatAttachmentMimeType(csvWithBrowserMime), "text/plain")
})

test("unknown binaries, archives, and legacy formats stay rejected", () => {
  for (const name of ["tool.exe", "bundle.zip", "raw.bin", "native.dll", "archive.tar", "installer.msi"]) {
    const file = new File([new Uint8Array([0x4d, 0x5a, 0x90])], name, { type: "application/octet-stream" })
    assert.equal(resolveStudioChatAttachmentMimeType(file), null, `${name} is rejected`)
  }
  // The model names a Studio key; the composer says it in the reader's language (#194).
  const said = (name: string) => CODEVALANCHE_STUDIO_MESSAGES_EN[formatUnsupportedStudioChatAttachmentMessage([new File([""], name)])]
  assert.match(said("design.fig"), /Export the frame as PNG, SVG or PDF/)
  assert.match(said("legacy.doc"), /Save the document as DOCX or PDF/)
  assert.match(said("raw.bin"), /code and data text files/i, "the generic message names the supported textual family")
})

test("client extension allowlist mirrors the server MIME/extension matrix", () => {
  for (const [extension, mimeType] of STUDIO_CHAT_ATTACHMENT_EXTENSION_MIME_TYPES) {
    assert.ok(
      (CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_TYPES as readonly string[]).includes(mimeType),
      `server accepts MIME ${mimeType} for client extension ${extension}`,
    )
    const acceptedExtensions = CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_EXTENSIONS[mimeType]
    assert.ok(acceptedExtensions, `server has an extension policy for ${mimeType}`)
    assert.ok(
      acceptedExtensions!.includes(extension.slice(1)),
      `server accepts extension ${extension} for ${mimeType}`,
    )
  }
})

test("large paste keeps every byte while the preview stays bounded", () => {
  const pasted = "req-line âșț\n".repeat(4_000)
  assert.ok(pasted.length > STUDIO_CHAT_TEXT_ATTACHMENT_PROMPT_PREVIEW_MAX_CHARS)
  const detected = detectStudioSmartLargePaste(pasted)
  assert.ok(detected, "large paste is detected")
  assert.equal(detected!.content, pasted.replace(/\r\n/g, "\n").trim(), "full pasted content is preserved")
  assert.ok(detected!.content.length > 12_000, "content is not preview-truncated")
  assert.ok(detected!.preview.length <= 903, "preview stays bounded")
  assert.ok(STUDIO_SMART_LARGE_PASTE_MIN_CHARS >= 5_000)

  const small = detectStudioSmartLargePaste("short paste")
  assert.equal(small, null)
})

test("failed large paste restores the original text into the composer prompt", () => {
  const pasted = "line\n".repeat(2_000)
  assert.equal(
    buildStudioLargePasteRecoveryPrompt("", pasted),
    pasted,
    "empty composer receives the pasted text verbatim",
  )
  const restored = buildStudioLargePasteRecoveryPrompt("Existing draft", pasted)
  assert.equal(restored, `Existing draft\n\n${pasted}`)
  assert.equal(restored.includes(pasted), true, "no pasted byte is lost on recovery")
})

test("composer and hook wire large paste recovery through the rejection callback", async () => {
  const panelSource = readCodevalancheStudioChatPanelSource()
  const hookSource = await fs.readFile("app/studio/_components/containers/useStudioChatAttachments.ts", "utf8")

  assert.match(panelSource, /buildStudioLargePasteRecoveryPrompt/, "panel restores the pasted text on failure")
  assert.match(panelSource, /onRejected/, "panel passes a rejection callback for large paste")
  assert.match(hookSource, /onRejected/, "hook exposes per-file rejection")
  assert.match(hookSource, /removeFailedUpload/, "hook can remove a failed large-paste chip instead of stranding it")
})

test("multi-file attachment preparation preserves picker order before concurrent upload", async () => {
  const hookSource = await fs.readFile("app/studio/_components/containers/useStudioChatAttachments.ts", "utf8")

  assert.doesNotMatch(
    hookSource,
    /Promise\.all\(selectedFiles\.map\(\(file\) => uploadChatAttachmentFile\(file, options\)\)\)/,
    "individual preparation must not race optimistic chip insertion",
  )
  assert.match(
    hookSource,
    /const preparedFiles = await Promise\.all\(selectedFiles\.map/,
    "preparation results retain the file picker's array order",
  )
  assert.match(
    hookSource,
    /for \(const preparedFile of preparedFiles\)/,
    "optimistic chips are inserted from the ordered preparation result",
  )
})

/**
 * Attachment capability is a property of the ROUTE a run will take, not of the
 * model's name. Two surfaces answer it and they must agree:
 *
 * - the composer, through `supportsStudioChatAttachmentsModel`, and
 * - the selected run route, which must carry the files without degrading them.
 *
 * Subscription and BYOK agent ids carry attachments on the desktop protocol,
 * where the files are handed to the harness directly. The underlying text
 * transport capability remains a separate fact.
 */
const ROUTE_PROBE_BASE = {
  submittedPrompt: 'Preview annotation: h1 "Before" Requested change: Make this headline clearer.',
  shouldRunBrowserPreview: false,
  attachmentCount: 1,
  selectedLocalModelIsRunnable: false,
  hasDesktopModelWorkspaceRoot: true,
  desktopModeEnabled: true,
  desktopPlatform: "windows" as const,
  hasDesktopModeWorkspaceRoot: true,
  externalAgentReadiness: { canRun: true, title: "", detail: "" },
  hasExactModelChoice: true,
}

test("composer offers attachments exactly when the run route can deliver them natively", () => {
  const cases = [
    { modelId: "claude:claude-sonnet-5", mode: "write" as const, permissionMode: "full" as const, providerId: "anthropic-cli", route: "desktop-protocol", attachable: true },
    // W3 pass-through: Claude chat runs in its own runtime (desktop-protocol),
    // which carries attachments natively.
    { modelId: "claude:claude-sonnet-5", mode: "chat" as const, permissionMode: "ask" as const, providerId: "anthropic-cli", route: "desktop-protocol", attachable: true },
    { modelId: "zai:glm-5.2", mode: "write" as const, permissionMode: "full" as const, providerId: "zai", route: "desktop-protocol", attachable: true },
    { modelId: "anthropic:claude-3-5-haiku-latest", mode: "write" as const, permissionMode: "full" as const, providerId: "anthropic", route: "desktop-protocol", attachable: true },
  ]

  for (const entry of cases) {
    const route = selectAgentChatRunRoute({
      ...ROUTE_PROBE_BASE,
      mode: entry.mode,
      submittedModelId: entry.modelId,
      submittedModelProviderId: entry.providerId,
      permissionMode: entry.permissionMode,
    })
    assert.equal(route.kind, entry.route, `${entry.modelId} (${entry.mode}) routes to ${entry.route}`)

    const composerAllows = supportsStudioChatAttachmentsModel(entry.modelId, {
      desktopModeEnabled: true,
      permissionMode: entry.permissionMode,
    })
    assert.equal(
      composerAllows,
      entry.attachable,
      `${entry.modelId} (${entry.mode}) attachment offer must match its route`,
    )
    // The two surfaces must never disagree: a composer that offers attachments
    // on a route that cannot carry them is the P85/P86 dead end.
    assert.equal(
      composerAllows,
      route.kind === "desktop-protocol",
      `${entry.modelId} (${entry.mode}) composer offer must track the native route`,
    )
  }
})

test("text-provider multipart capability stays distinct from desktop attachment delivery", () => {
  // These provider transports do not accept native multipart input themselves.
  // Desktop protocol delivery may still materialize files for their harness.
  for (const modelId of [
    "claude:claude-sonnet-5",
    "claude:claude-fable-5",
    "claude:claude-haiku-4-5-20251001",
    "anthropic:claude-3-5-haiku-latest",
    "zai:glm-5.2",
    "zai-plan:glm-5.2",
  ]) {
    assert.equal(
      supportsTextModelMultipartInput(modelId),
      false,
      `${modelId} must not claim native multipart text input`,
    )
    assert.equal(
      resolveTextModelCapabilityProfile(modelId).nativeMultipartInput,
      false,
      `${modelId} capability profile remains the transport authority`,
    )
  }

  // Models that genuinely accept multipart input keep passing the same gate.
  for (const modelId of ["openai:gpt-5.5", "gemini:gemini-3.1-pro"]) {
    assert.equal(supportsTextModelMultipartInput(modelId), true, `${modelId} still passes the loop gate`)
  }
})

/**
 * A server refusal has to arrive at the user as the server's own sentence --
 * "which file, and why" -- and it must not take the composer down with it.
 * The reducer is the surface that decides both, so it is driven directly.
 */
test("a refused upload shows the server message on its own chip and leaves the composer usable", () => {
  const initial = createInitialStudioState({
    previewSession: null,
    attachmentBatchId: "cab_ui",
  })
  const chip = (localId: string, fileName: string): StudioChatPendingAttachment => ({
    localId,
    id: null,
    batchId: "cab_ui",
    fileName,
    mimeType: "image/png",
    sizeBytes: 8,
    kind: "image",
    previewUrl: null,
    previewText: null,
    status: "uploading",
    error: null,
  })

  const withBoth = [chip("local_bad", "document.png"), chip("local_good", "mockup.png")]
    .reduce(
      (state, attachment) => studioReducer(state, { type: "chat/addPendingAttachment", attachment }),
      initial,
    )

  // The exact sentence the route returns for ATTACH-05946.
  const serverMessage =
    'Attachment "document.png": extension .png does not match the declared type '
    + "application/pdf. Expected .pdf."
  const afterRefusal = studioReducer(withBoth, {
    type: "chat/updatePendingAttachment",
    localId: "local_bad",
    patch: { status: "error", error: serverMessage },
  })

  const attachments = selectStudioChatState(afterRefusal).pendingChatAttachments
  const refused = attachments.find((attachment) => attachment.localId === "local_bad")
  assert.equal(refused?.status, "error")
  assert.equal(refused?.error, serverMessage, "the chip shows the server's message verbatim")
  assert.match(refused?.error || "", /document\.png/, "the user is told which file")

  const survivor = attachments.find((attachment) => attachment.localId === "local_good")
  assert.equal(survivor?.status, "uploading", "one refusal must not disturb the other attachments")
  assert.equal(survivor?.error, null)
  assert.equal(attachments.length, 2, "the composer keeps every chip it had")
})

test("the upload client reads the server's failure classification and keeps no second one", async () => {
  const hookSource = await fs.readFile(
    "app/studio/_components/containers/useStudioChatAttachments.ts",
    "utf8",
  )

  // The answer is read by the client generated from the engine's contract.
  assert.match(
    hookSource,
    /import \{ uploadWorkspaceAttachment \} from "[./]+\/lib\/agent\/codevalancheWorkspaceAttachments\.ts"/,
    "the hook reads the answer through the generated client",
  )
  assert.doesNotMatch(hookSource, /\.json\(\)/, "the hook does not decode an answer by hand")
  assert.doesNotMatch(
    hookSource,
    /"attachment_mime_extension_mismatch"/,
    "the client must not restate the server's codes as its own literals",
  )
  assert.match(
    hookSource,
    // FN limits: a rate-limit answer is presented from its errorInfo; any other server message passes through unchanged.
    /throw new (?:Error\(|StudioContainerError\([^,]+, )localizeStudioChatAttachmentError\(payload\.error \|\| studioT\("studio\.attachment\.uploadFailed"\), payload\.errorInfo\)\)/,
    "the server's message is what the chip ends up showing",
  )
})
