import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { codevalancheSharedSurfaceStandIns } from "./_helpers/codevalancheSharedSurfaceStandIns.mts"

const REPO_ROOT = path.resolve(import.meta.dirname, "..")
const COORDINATION_PANELS_PATH = path.join(
  REPO_ROOT,
  "app/studio/_components/CodevalancheStudioChatCoordinationPanels.tsx",
)
const FOLLOW_UP_MODEL_PATH = path.join(
  REPO_ROOT,
  "app/studio/_components/codevalancheStudioComposerFollowUpQueueModel.ts",
)
const FLOATING_MENU_GEOMETRY_PATH = path.join(
  REPO_ROOT,
  "app/studio/_components/codevalancheStudioFloatingMenuGeometry.ts",
)
// Lot E — E2 (D-8): a queued row reads through the transcript's own formatter,
// so the real formatter and the three modules it reads are compiled in too.
const PREVIEW_ANNOTATION_DISPLAY_PATHS = {
  "./previewAnnotationDisplay": "app/studio/_components/previewAnnotationDisplay.ts",
  "../../../lib/codevalanche/workspace/workspaceConversationPreviewAnnotation.ts":
    "lib/codevalanche/workspace/workspaceConversationPreviewAnnotation.ts",
  "../../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts":
    "lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts",
  "./workspacePreviewInspectorProtocol.ts": "lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts",
  // The chips read page links since Pages (7348a02d9c); the harness map had not followed.
  "./codevalanchePageLink.ts": "lib/codevalanche/workspace/codevalanchePageLink.ts",
  "../../agent/codevalancheUntrustedDataEnvelope.ts": "lib/agent/codevalancheUntrustedDataEnvelope.ts",
  "../../desktop/codevalanchePageCommentTurn.ts": "lib/desktop/codevalanchePageCommentTurn.ts",
  "../limitUnicodeScalars.ts": "lib/limitUnicodeScalars.ts",
  "../generated/contracts/wire-constants/wire-constants.ts": "lib/generated/contracts/wire-constants/wire-constants.ts",
  "./visual/sourceBinding.ts": "lib/codevalanche/workspace/visual/sourceBinding.ts",
  // The formatter strips a Figma context block before it formats the turn.
  "../../../lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts":
    "lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts",
  "./codevalancheFigmaUrl.ts": "lib/codevalanche/browser/codevalancheFigmaUrl.ts",
  "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts": "lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts",
  "./codevalancheStudioMidRunMessageModel": "app/studio/_components/codevalancheStudioMidRunMessageModel.ts",
} as const

const PINNED_IDENTITIES = {
  node: `v${(await fs.readFile(path.join(REPO_ROOT, ".node-version"), "utf8")).trim().replace(/^v/, "")}`,
  playwright: "1.66.1",
  react: "19.3.1",
  reactDom: "19.3.1",
  scheduler: "0.28.0",
  typescript: "5.9.3",
} as const

type TypeScriptRuntime = typeof import("typescript")

type CompiledProductionModule = {
  code: string
  sha256: string
}

test("actual compact queued follow-up menu makes the selected row next and moves only available rows", async (t) => {
  const sharedModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES?.trim() || path.join(REPO_ROOT, "node_modules")
  const sharedRequire = createRequire(path.join(sharedModules, "syn-cap-037-test-runtime.cjs"))
  const typescript = sharedRequire("typescript") as TypeScriptRuntime
  const { chromium } = sharedRequire("playwright") as typeof import("playwright")

  const identities = {
    node: process.version,
    playwright: await readPackageVersion(sharedModules, "playwright"),
    react: await readPackageVersion(sharedModules, "react"),
    reactDom: await readPackageVersion(sharedModules, "react-dom"),
    scheduler: await readPackageVersion(sharedModules, "scheduler"),
    typescript: await readPackageVersion(sharedModules, "typescript"),
  }
  assert.deepEqual(identities, PINNED_IDENTITIES, `NOT QUALIFIED: the apparatus is pinned to Node ${PINNED_IDENTITIES.node} (.node-version); this run used ${process.version}. Run it with scratchpad/consolidated-node-runtime/node.exe`)

  const compiledPanels = await compileExactProductionSource(typescript, COORDINATION_PANELS_PATH)
  const compiledFollowUpModel = await compileExactProductionSource(typescript, FOLLOW_UP_MODEL_PATH)
  const compiledGeometry = await compileExactProductionSource(typescript, FLOATING_MENU_GEOMETRY_PATH)
  const compiledAnnotationDisplay = Object.fromEntries(await Promise.all(
    Object.entries(PREVIEW_ANNOTATION_DISPLAY_PATHS).map(async ([id, relativePath]) =>
      [id, await compileExactProductionSource(typescript, path.join(REPO_ROOT, relativePath))] as const),
  ))
  t.diagnostic(JSON.stringify({
    identities,
    productionSourceSha256: {
      CodevalancheStudioChatCoordinationPanels: compiledPanels.sha256,
      codevalancheStudioComposerFollowUpQueueModel: compiledFollowUpModel.sha256,
      codevalancheStudioFloatingMenuGeometry: compiledGeometry.sha256,
    },
  }))

  const bundle = await buildBrowserBundle({
    sharedModules,
    compiledPanels,
    compiledFollowUpModel,
    compiledGeometry,
    compiledAnnotationDisplay,
  })
  const server = createServer((request, response) => {
    if (request.url === "/bundle.js") {
      response.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
      response.end(bundle)
      return
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    response.end(`<!doctype html>
      <html>
        <head>
          <meta charset="utf-8">
          <style>
            .hidden { display: none; }
            .fixed { position: fixed; }
            @media (min-width: 640px) { .sm\\:inline-flex { display: inline-flex; } }
          </style>
        </head>
        <body><div id="root"></div><script src="/bundle.js"></script></body>
      </html>`)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address === "object")

  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 600, height: 800 } })
    const startupError = new Promise<never>((_resolve, reject) => page.once("pageerror", reject))
    void startupError.catch(() => undefined)
    await page.goto(`http://127.0.0.1:${address.port}/`)
    await Promise.race([
      page.waitForFunction(() => globalThis.__synCap037Harness?.order().length === 2),
      startupError,
    ])
    assert.equal((await page.viewportSize())?.width, 600)

    await openMenuForPrompt(page, "Later follow-up")
    assert.equal(await page.getByRole("button", { name: "Make next", exact: true }).count(), 1)
    assert.equal(await page.getByRole("button", { name: "Move later", exact: true }).count(), 0)
    assert.equal(await page.getByRole("button", { name: "Edit message", exact: true }).count(), 1)
    assert.equal(await page.getByRole("button", { name: "Turn off queueing", exact: true }).count(), 1)
    await page.getByRole("button", { name: "Make next", exact: true }).click()
    await page.waitForFunction(() => globalThis.__synCap037Harness.order().join(",") === "later,first")
    assert.deepEqual(await page.evaluate(() => globalThis.__synCap037Harness.events()), [
      ["make-next", "later"],
    ])

    await openMenuForPrompt(page, "Later follow-up")
    assert.equal(await page.getByRole("button", { name: "Make next", exact: true }).count(), 0)
    assert.equal(await page.getByRole("button", { name: "Move later", exact: true }).count(), 1)
    await page.getByRole("button", { name: "Move later", exact: true }).click()
    await page.waitForFunction(() => globalThis.__synCap037Harness.order().join(",") === "first,later")
    assert.deepEqual(await page.evaluate(() => globalThis.__synCap037Harness.events()), [
      ["make-next", "later"],
      ["move", "later", "down"],
    ])

    await page.evaluate(() => globalThis.__synCap037Harness.showOneRow())
    await page.waitForFunction(() => globalThis.__synCap037Harness.order().join(",") === "first")
    await openMenuForPrompt(page, "First follow-up")
    assert.equal(await page.getByRole("button", { name: "Make next", exact: true }).count(), 0)
    assert.equal(await page.getByRole("button", { name: "Move later", exact: true }).count(), 0)
    assert.equal(await page.getByRole("button", { name: "Edit message", exact: true }).count(), 1)
    assert.equal(await page.getByRole("button", { name: "Turn off queueing", exact: true }).count(), 1)
    assert.deepEqual(await page.evaluate(() => globalThis.__synCap037Harness.events()), [
      ["make-next", "later"],
      ["move", "later", "down"],
    ])

    await page.evaluate(() => globalThis.__synCap037Harness.showPausedRows())
    await page.getByTestId("studio-queued-follow-up-row").first().waitFor()
    await page.waitForFunction(() => document.querySelector('p[title="Paused first"]') !== null)
    assert.equal(await page.getByTestId("studio-queued-follow-up-retry").count(), 1,
      "only the first held row offers Retry, visibly on the row")
    const pausedFirstRow = page.getByTestId("studio-queued-follow-up-row").filter({ has: page.locator('p[title="Paused first"]') })
    assert.equal(await pausedFirstRow.getByTestId("studio-queued-follow-up-retry").isVisible(), true)
    await pausedFirstRow.getByTestId("studio-queued-follow-up-retry").click()

    await page.evaluate(() => globalThis.__synCap037Harness.showUnknownDelivery())
    await page.waitForFunction(() => {
      const rows = document.querySelectorAll('[data-testid="studio-queued-follow-up-row"]')
      return rows.length === 1 && rows[0]?.getAttribute("data-queue-state") === "delivery_unknown"
    })
    const unknownRow = page.getByTestId("studio-queued-follow-up-row").first()
    await unknownRow.getByTestId("queued-follow-up-menu-trigger").click()
    await page.locator("body > div.fixed").waitFor({ state: "visible" })
    // #159: an unconfirmed Steer is resent or dropped from its menu; it shows no
    // Steer of its own, whose greyed tooltip blamed a run that was in fact live.
    assert.equal(await unknownRow.getByTestId("studio-queued-follow-up-steer").count(), 0)
    assert.equal(await page.getByTestId("studio-queued-follow-up-resend").count(), 1)
    assert.equal(await page.getByTestId("studio-queued-follow-up-discard").count(), 1)
    await page.getByTestId("studio-queued-follow-up-resend").click()
    await unknownRow.getByTestId("queued-follow-up-menu-trigger").click()
    await page.locator("body > div.fixed").waitFor({ state: "visible" })
    await page.getByTestId("studio-queued-follow-up-discard").click()
    assert.deepEqual(await page.evaluate(() => globalThis.__synCap037Harness.events().slice(-3)), [
      ["retry", "paused-first"],
      ["resend", "unknown"],
      ["discard", "unknown"],
    ])

    // 1.1.85.2 R2 Chat (17 Dec 2026): a menu that closed on every scroll vanished while the transcript scrolled by
    // itself. Another scroller moving (the transcript following new text) keeps the menu on its trigger; a scroll
    // that takes the trigger out of the window closes it.
    await unknownRow.getByTestId("queued-follow-up-menu-trigger").click()
    const openMenu = page.locator("body > div.fixed")
    await openMenu.waitFor({ state: "visible" })
    const anchor = () => page.evaluate(() => {
      const trigger = document.querySelector('[data-testid="queued-follow-up-menu-trigger"][aria-expanded="true"]')!.getBoundingClientRect()
      const menu = document.querySelector("body > div.fixed")!.getBoundingClientRect()
      return [Math.round(trigger.top - menu.top), Math.round(trigger.right - menu.right)]
    })
    const anchoredBefore = await anchor()
    await page.evaluate(() => {
      const transcript = document.createElement("div")
      transcript.style.cssText = "height: 100px; overflow-y: auto"
      transcript.innerHTML = '<div style="height: 1000px"></div>'
      document.body.append(transcript)
      transcript.scrollTop = 200
    })
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await openMenu.isVisible(), true, "the menu stays open when another scroller moves")
    assert.deepEqual(await anchor(), anchoredBefore, "and stays on its trigger")
    await page.evaluate(() => {
      const spacer = document.createElement("div")
      spacer.style.height = "4000px"
      document.body.append(spacer)
      window.scrollTo(0, 3000)
    })
    await openMenu.waitFor({ state: "detached" })

    await page.evaluate(() => globalThis.__synCap037Harness.unmount())
  } finally {
    await browser.close()
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
})

async function openMenuForPrompt(page: import("playwright").Page, body: string) {
  const row = page.locator(`p[title=${JSON.stringify(body)}]`).locator("..")
  const trigger = row.getByRole("button", { name: "More queued follow-up actions", exact: true })
  assert.equal(await trigger.isDisabled(), false, `${body} menu must remain operable`)
  await trigger.click()
  await page.waitForTimeout(50)
  const menu = page.locator("body > div.fixed")
  if (!await menu.isVisible()) {
    const diagnostic = await page.evaluate(() => ({
      row: Array.from(document.querySelectorAll('[data-testid="studio-queued-follow-up-row"]')).map((element) => ({
        state: element.getAttribute("data-queue-state"),
        text: element.textContent,
        buttons: Array.from(element.querySelectorAll("button")).map((button) => ({
          testId: button.dataset.testid,
          expanded: button.getAttribute("aria-expanded"),
          disabled: button.disabled,
          label: button.getAttribute("aria-label"),
        })),
      })),
      portal: document.querySelector("body > div.fixed")?.outerHTML.slice(0, 800) ?? null,
    }))
    assert.fail(`menu did not open for ${body}: ${JSON.stringify(diagnostic)}`)
  }
}

async function compileExactProductionSource(
  typescript: TypeScriptRuntime,
  absolutePath: string,
): Promise<CompiledProductionModule> {
  const bytes = await fs.readFile(absolutePath)
  const result = typescript.transpileModule(bytes.toString("utf8"), {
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
  return {
    code: result.outputText,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  }
}

async function readPackageVersion(sharedModules: string, packageName: string): Promise<string> {
  const packageJson = JSON.parse(
    await fs.readFile(path.join(sharedModules, packageName, "package.json"), "utf8"),
  ) as { version?: string }
  assert.equal(typeof packageJson.version, "string", `${packageName} must expose a package version`)
  return packageJson.version
}

async function buildBrowserBundle(input: {
  sharedModules: string
  compiledPanels: CompiledProductionModule
  compiledFollowUpModel: CompiledProductionModule
  compiledGeometry: CompiledProductionModule
  compiledAnnotationDisplay: Record<string, CompiledProductionModule>
}): Promise<string> {
  const readRuntime = (packageName: string, file: string) => fs.readFile(
    path.join(input.sharedModules, packageName, "cjs", file),
    "utf8",
  )
  const [react, jsxRuntime, reactDom, reactDomClient, scheduler] = await Promise.all([
    readRuntime("react", "react.development.js"),
    readRuntime("react", "react-jsx-runtime.development.js"),
    readRuntime("react-dom", "react-dom.development.js"),
    readRuntime("react-dom", "react-dom-client.development.js"),
    readRuntime("scheduler", "scheduler.development.js"),
  ])

  const prelude = String.raw`
    globalThis.process = { env: { NODE_ENV: "development" } };
    const __synCap037Modules = Object.create(null);
    const __synCap037Cache = Object.create(null);
    globalThis.__synCap037Define = (id, factory) => {
      if (__synCap037Modules[id]) throw new Error("Duplicate SYN-CAP-037 module: " + id);
      __synCap037Modules[id] = factory;
    };
    globalThis.__synCap037Require = (id) => {
      if (__synCap037Cache[id]) return __synCap037Cache[id].exports;
      const factory = __synCap037Modules[id];
      if (!factory) throw new Error("Unexpected SYN-CAP-037 dependency: " + id);
      const module = { exports: {} };
      __synCap037Cache[id] = module;
      factory(__synCap037Require, module, module.exports);
      return module.exports;
    };
    globalThis.__synCap037Unexpected = (name) => function unexpectedDependencyInvocation() {
      throw new Error("Unexpected SYN-CAP-037 dependency invocation: " + name);
    };
  `
  const strictStubs = String.raw`
    __synCap037Define("./codevalancheStudioChatPanelShared", (require, module) => {
      module.exports = { STUDIO_ROUND_ICON_BUTTON_CLASS: "round-icon" };
    });
    // The panels re-export the composer radius classes from the extracted composer surface.
    __synCap037Define("./CodevalancheStudioComposerSurface", (require, module) => {
      module.exports = { COMPOSER_SURFACE_BOTTOM_RADIUS_CLASS: "rounded-b-[var(--ui-radius-md)]", COMPOSER_SURFACE_RADIUS_CLASS: "rounded-[var(--ui-radius-md)]" };
    });
    __synCap037Define("./containers/agentChatQueuedPromptOperations", (require, module) => {
      module.exports = { STUDIO_CHAT_QUEUED_PROMPT_LIMIT: 8 };
    });
    __synCap037Define("./containers/agentChatQueuedPromptOperations.ts", (require, module) => {
      module.exports = { STUDIO_CHAT_QUEUED_PROMPT_LIMIT: 8 };
    });
    ${Object.entries(codevalancheSharedSurfaceStandIns()).map(([id, code]) => `__synCap037Define(${JSON.stringify(id)}, (require, module, exports) => {${code}});`).join("\n")}
    __synCap037Define("@/components/ui/button", (require, module) => {
      const React = require("react");
      module.exports = {
        Button({ variant, size, children, ...props }) {
          return React.createElement("button", props, children);
        },
      };
    });
    __synCap037Define("lucide-react", (require, module) => {
      const React = require("react");
      const icon = (name) => function StrictTestIcon({ children, ...props }) {
        return React.createElement("span", { ...props, "data-icon": name }, children);
      };
      module.exports = Object.fromEntries([
        "Activity", "ArrowUp", "Check", "CircleAlert", "CornerDownRight", "FileText", "RotateCcw",
        "GripVertical", "MoreHorizontal", "Ellipsis", "CirclePlus", "Pencil", "MessageSquare", "Trash2", "X",
      ].map((name) => [name, icon(name)]));
    });
    // The icons moved to the library's own folder (26 Nov 2026): the same strict set under its new name.
    __synCap037Define("@/components/ui/icons", (require, module) => { module.exports = require("lucide-react"); });
    // Drawn by the revision notice and the paused line, other panels of the same file; the queued rows do not use them.
    __synCap037Define("@/components/ui/banner", (require, module) => { module.exports = { Banner: __synCap037Unexpected("Banner") }; });
    __synCap037Define("@/components/ui/decision-surface", (require, module) => { module.exports = { DecisionButton: __synCap037Unexpected("DecisionButton") }; });
    __synCap037Define("@/app/studio/_components/runningAgentProgressModel", (require, module) => {
      module.exports = { buildRunningAgentProgress: __synCap037Unexpected("buildRunningAgentProgress") };
    });
    __synCap037Define("@/lib/ui/interaction-styles", (require, module) => {
      module.exports = { PLATFORM_FOCUS_RING_CLASS: "", PLATFORM_TRANSITION_COLORS_CLASS: "" };
    });
    __synCap037Define("@/lib/localization/codevalancheStudioLocalization", (require, module) => {
      const copy = {
        "studio.core.editMessage": "Edit message",
        "studio.core.makeNext": "Make next",
        "studio.core.more": "More",
        "studio.core.moreQueuedFollowUpActions": "More queued follow-up actions",
        "studio.core.moveBack": "Move back",
        "studio.core.moveLater": "Move later",
        "studio.core.moveQueuedFollowUpBack": "Move queued follow-up back",
        "studio.core.moveQueuedFollowUpEarlier": "Move queued follow-up earlier",
        "studio.core.moveQueuedFollowUpLater": "Move queued follow-up later",
        "studio.core.moveQueuedFollowUpNext": "Move queued follow-up next",
        "studio.core.next": "Next",
        "studio.core.queuedFollowUpRunsNext": "Queued follow-up runs next",
        "studio.core.removeQueuedFollowUp": "Remove queued follow-up",
        "studio.core.retryQueuedFollowUp": "Retry this queued follow-up",
        "studio.core.retry": "Retry",
        "studio.core.sendQueuedFollowUpAgain": "Send again",
        "studio.core.discardQueuedFollowUpDelivery": "Discard",
        "studio.core.runsNext": "Runs next",
        "studio.core.turnOffQueueing": "Turn off queueing",
      };
      module.exports = { translateCodevalancheStudio: (key) => copy[key] || key };
    });
    __synCap037Define("../../../lib/localization/codevalancheStudioLocalization.ts", (require, module) => { module.exports = require("@/lib/localization/codevalancheStudioLocalization"); });
    __synCap037Define("@/lib/codevalanche/workspace/workspaceSchemas.ts", (require, module) => {
      module.exports = {};
    });
    __synCap037Define("@/app/studio/_components/workspaceRevisionNoticeModel", (require, module) => {
      module.exports = {
        buildWorkspaceRevisionNoticePresentation: __synCap037Unexpected("buildWorkspaceRevisionNoticePresentation"),
        getCoordinationActionLabel: __synCap037Unexpected("getCoordinationActionLabel"),
        selectCoordinationDiffPreviews: __synCap037Unexpected("selectCoordinationDiffPreviews"),
      };
    });
    __synCap037Define("./CodevalancheStudioCoordinationDiffPreview", (require, module) => {
      module.exports = { CoordinationDiffPreview: __synCap037Unexpected("CoordinationDiffPreview") };
    });
    __synCap037Define("./codevalancheStudioComposerFollowUpQueueModel", (require, module) => {
      module.exports = require("codevalancheStudioComposerFollowUpQueueModel");
    });
    __synCap037Define("./codevalancheStudioFloatingMenuGeometry", (require, module) => {
      module.exports = require("codevalancheStudioFloatingMenuGeometry");
    });
  `
  const mount = String.raw`
    (() => {
      const React = __synCap037Require("react");
      const ReactDOMClient = __synCap037Require("react-dom/client");
      const { QueuedFollowUpPanel } = __synCap037Require("CodevalancheStudioChatCoordinationPanels");
      if (typeof QueuedFollowUpPanel !== "function") throw new Error("Actual QueuedFollowUpPanel export is missing");
      const fixtures = [
        { id: "first", body: "First follow-up", createdAt: "2026-08-09T10:00:00.000Z", attachments: [] },
        { id: "later", body: "Later follow-up", createdAt: "2026-08-09T10:01:00.000Z", attachments: [] },
      ];
      const events = [];
      let setRowsFromHarness;
      function Harness() {
        const [rows, setRows] = React.useState(fixtures);
        setRowsFromHarness = setRows;
        return React.createElement(QueuedFollowUpPanel, {
          connectedAbove: false,
          queuedPrompts: rows,
          onClearQueuedPrompts: () => events.push(["clear"]),
          onEditQueuedPrompt: (id) => events.push(["edit", id]),
          onMoveQueuedPrompt: (id, direction) => {
            if (direction !== "down") throw new Error("Unexpected move direction: " + direction);
            events.push(["move", id, direction]);
            setRows((current) => {
              const index = current.findIndex((row) => row.id === id);
              if (index < 0 || index >= current.length - 1) throw new Error("Invalid move target: " + id);
              const next = current.slice();
              [next[index], next[index + 1]] = [next[index + 1], next[index]];
              return next;
            });
          },
          onRemoveQueuedPrompt: (id) => events.push(["remove", id]),
          onRetryQueuedPrompt: (id) => events.push(["retry", id]),
          onResendQueuedSteer: (id) => events.push(["resend", id]),
          onDiscardQueuedSteer: (id) => events.push(["discard", id]),
          onMakeQueuedPromptNext: (id) => {
            events.push(["make-next", id]);
            setRows((current) => {
              const selected = current.find((row) => row.id === id);
              if (!selected) throw new Error("Invalid next target: " + id);
              return [selected, ...current.filter((row) => row.id !== id)];
            });
          },
        });
      }
      const root = ReactDOMClient.createRoot(document.getElementById("root"));
      root.render(React.createElement(Harness));
      globalThis.__synCap037Harness = {
        events: () => events.map((entry) => entry.slice()),
        order: () => Array.from(document.querySelectorAll("p[title]")).map((element) => {
          const title = element.getAttribute("title");
          return title === "First follow-up" ? "first" : title === "Later follow-up" ? "later" : title;
        }),
        showOneRow: () => setRowsFromHarness([fixtures[0]]),
        showPausedRows: () => setRowsFromHarness([
          { id: "paused-first", body: "Paused first", createdAt: "2026-08-09T10:02:00.000Z", attachments: [], queueDelivery: { state: "paused" } },
          { id: "paused-second", body: "Paused second", createdAt: "2026-08-09T10:03:00.000Z", attachments: [], queueDelivery: { state: "paused" } },
        ]),
        showUnknownDelivery: () => setRowsFromHarness([
          { id: "unknown", body: "Unconfirmed delivery", createdAt: "2026-08-09T10:04:00.000Z", attachments: [], queueDelivery: { state: "delivery_unknown" } },
        ]),
        unmount: () => root.unmount(),
      };
    })();
  `

  return [
    prelude,
    wrapCommonJsModule("react", react),
    wrapCommonJsModule("react/jsx-runtime", jsxRuntime),
    wrapCommonJsModule("scheduler", scheduler),
    wrapCommonJsModule("react-dom", reactDom),
    wrapCommonJsModule("react-dom/client", reactDomClient),
    strictStubs,
    wrapCommonJsModule("codevalancheStudioComposerFollowUpQueueModel", input.compiledFollowUpModel.code),
    wrapCommonJsModule("codevalancheStudioFloatingMenuGeometry", input.compiledGeometry.code),
    ...Object.entries(input.compiledAnnotationDisplay).map(([id, compiled]) => wrapCommonJsModule(id, compiled.code)),
    // The page-comment turn names the envelope and the page links by its own relative paths.
    `__synCap037Define("../agent/codevalancheUntrustedDataEnvelope.ts", (require, module) => {
      module.exports = require("../../agent/codevalancheUntrustedDataEnvelope.ts");
    });`,
    `__synCap037Define("../codevalanche/workspace/codevalanchePageLink.ts", (require, module) => {
      module.exports = require("./codevalanchePageLink.ts");
    });`,
    // The same chips module, as the conversation formatter names it.
    `__synCap037Define("./workspacePreviewAnnotationChips.ts", (require, module) => {
      module.exports = require("../../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts");
    });`,
    wrapCommonJsModule("CodevalancheStudioChatCoordinationPanels", input.compiledPanels.code),
    mount,
  ].join("\n")
}

function wrapCommonJsModule(id: string, code: string): string {
  return `__synCap037Define(${JSON.stringify(id)}, function(require, module, exports) {\n${code}\n});`
}

declare global {
  var __synCap037Harness: {
    events: () => string[][]
    order: () => string[]
    showOneRow: () => void
    showPausedRows: () => void
    showUnknownDelivery: () => void
    unmount: () => void
  }
}
