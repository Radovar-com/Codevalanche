/**
 * #158 (owner, 12 Oct 2026): THE FOLLOW-UP FRAME IS NEVER WIDER THAN THE COMPOSER.
 *
 * The owner's installed 0.2.9222 drew the "N follow-up queued" frame wider than
 * the composer under it (x 37..1355 over x 55..1338). Its CSS meant "16px
 * narrower than the composer", but it measured a different column: the frame
 * sat in a 680px rail padded by `px-3`, its breakpoints were the VIEWPORT's
 * (640px, 720px), and the composer is `w-[calc(100%-2*gutter)]` of the CHAT
 * column, with the density's gutter. Whenever the chat column is narrower than
 * the window -- the side panel open, the sidebar open -- or the density moves
 * the gutter, the two formulas disagree and the frame sticks out.
 *
 * Mounted in Chromium with the app's own compiled CSS: the REAL
 * `QueuedFollowUpPanel`, the REAL composer column constant and the REAL rail
 * constant the goal card sits on, at several window widths, chat-column widths
 * and all three densities. Every card stacked on the composer must sit inside
 * the composer's edges; the queue frame by exactly its declared inset on each
 * side.
 */
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { chromium } from "@playwright/test"
import ts from "typescript"

import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { codevalancheSharedSurfaceStandIns } from "../_helpers/codevalancheSharedSurfaceStandIns.mts"

const runtimeRequire = createRequire(import.meta.url)
const ROOT = path.join(import.meta.dirname, "../..")

type Layout = { viewport: number; chat: number | null; density: "comfortable" | "compact" | "spacious" }

/** Window widths with a narrower chat column (a side panel open), and windows the chat fills. */
const LAYOUTS: readonly Layout[] = (["comfortable", "compact", "spacious"] as const).flatMap((density) => [
  ...[340, 480, 600, 660, 675, 700, 719, 720, 760, 1100].map((chat) => ({ viewport: 1440, chat, density })),
  ...[390, 639, 640, 719, 720, 900, 1440].map((viewport) => ({ viewport, chat: null, density })),
])

test("mounted: the follow-up frame and the goal rail stay inside the composer at every width, chat width and density", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent("<div id=\"root\"></div>")
  await page.addStyleTag({ content: await motionRegressionCss() })
  await page.addScriptTag({ content: await buildBundle() })
  assert.deepEqual(errors, [], "the real components load")
  await page.evaluate(() => globalThis.__queueFrameHarness.render())
  await page.getByTestId("studio-queued-follow-up-row").first().waitFor()
  assert.deepEqual(errors, [])

  const violations: string[] = []
  for (const layout of LAYOUTS) {
    await page.setViewportSize({ width: layout.viewport, height: 900 })
    const measured = await page.evaluate((input) => {
      if (input.density === "comfortable") delete document.documentElement.dataset.uiDensity
      else document.documentElement.dataset.uiDensity = input.density
      document.getElementById("chat")!.style.width = input.chat === null ? "100%" : `${input.chat}px`
      const box = (selector: string) => document.querySelector<HTMLElement>(selector)!.getBoundingClientRect()
      const composer = box('[data-testid="codevalanche-agent-composer"]')
      const frame = box('[data-testid="studio-queue-frame"]')
      const goal = box('[data-testid="goal-card-probe"]')
      const frameElement = document.querySelector<HTMLElement>('[data-testid="studio-queue-frame"]')!
      return {
        composer: { left: composer.left, right: composer.right, width: composer.width },
        frame: { left: frame.left, right: frame.right },
        goal: { left: goal.left, right: goal.right },
        declaredInset: getComputedStyle(frameElement).getPropertyValue("--codevalanche-composer-queue-frame-inset").trim(),
      }
    }, layout)
    const name = `window ${layout.viewport}px, chat ${layout.chat ?? "full"}${layout.chat === null ? "" : "px"}, ${layout.density}`
    const left = measured.frame.left - measured.composer.left
    const right = measured.composer.right - measured.frame.right
    if (!(left > 0 && right > 0)) {
      violations.push(`${name}: the frame sticks out of the composer (left ${left.toFixed(1)}px, right ${right.toFixed(1)}px; composer ${measured.composer.width.toFixed(1)}px)`)
      continue
    }
    if (Math.abs(left - right) > 0.5) violations.push(`${name}: the frame is off-centre (left ${left.toFixed(1)}px, right ${right.toFixed(1)}px)`)
    const declared = Number.parseFloat(measured.declaredInset)
    if (!(declared > 0) || Math.abs(left - declared) > 0.5) {
      violations.push(`${name}: the frame is inset ${left.toFixed(1)}px, not its declared inset (${measured.declaredInset || "none declared"})`)
    }
    const goalLeft = measured.goal.left - measured.composer.left
    const goalRight = measured.composer.right - measured.goal.right
    if (!(goalLeft >= 1 && goalRight >= 1) || Math.abs(goalLeft - goalRight) > 0.5) {
      violations.push(`${name}: the goal card's rail is not inside the composer (left ${goalLeft.toFixed(1)}px, right ${goalRight.toFixed(1)}px)`)
    }
  }
  assert.deepEqual(violations, [], `cards stacked on the composer must sit inside it:\n  ${violations.join("\n  ")}`)
})

// ── the Chromium bundle ─────────────────────────────────────────────────────

async function buildBundle(): Promise<string> {
  const readRuntime = async (packageName: string, fileName: string) => {
    const root = path.dirname(runtimeRequire.resolve(`${packageName}/package.json`))
    return fs.readFile(path.join(root, "cjs", fileName), "utf8")
  }
  const compile = async (relative: string) => ts.transpileModule(await fs.readFile(path.join(ROOT, relative), "utf8"), {
    compilerOptions: { esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: relative,
  }).outputText
  const [react, jsxRuntime, reactDom, reactDomClient, scheduler] = await Promise.all([
    readRuntime("react", "react.development.js"),
    readRuntime("react", "react-jsx-runtime.development.js"),
    readRuntime("react-dom", "react-dom.development.js"),
    readRuntime("react-dom", "react-dom-client.development.js"),
    readRuntime("scheduler", "scheduler.development.js"),
  ])
  const translator = `
    const COPY = ${JSON.stringify(CODEVALANCHE_STUDIO_MESSAGES_EN)};
    exports.translateCodevalancheStudio = (key, values) => {
      let text = COPY[key];
      if (text && typeof text === "object") text = text[new Intl.PluralRules("en").select(Number(values && values.count))] ?? text.other;
      if (typeof text !== "string") return key;
      for (const [name, value] of Object.entries(values || {})) text = text.replaceAll("{" + name + "}", String(value));
      return text;
    };
  `
  const unexpected = (name: string) => `() => { throw new Error("Unexpected queue-frame dependency invocation: ${name}"); }`
  const queueLimit = "exports.STUDIO_CHAT_QUEUED_PROMPT_LIMIT = 8;"
  const shared = await compile("app/studio/_components/codevalancheStudioChatPanelShared.ts")
  const modules: Record<string, string> = {
    ...codevalancheSharedSurfaceStandIns(),
    react,
    "react/jsx-runtime": jsxRuntime,
    "react-dom": reactDom,
    "react-dom/client": reactDomClient,
    scheduler,
    // Real production modules: the panel, its queue model, and the composer's own column.
    panels: await compile("app/studio/_components/CodevalancheStudioChatCoordinationPanels.tsx"),
    "./codevalancheStudioChatPanelShared": shared,
    // The panel re-exports the composer surface radii (web remote), so the real module is part of the column.
    "./CodevalancheStudioComposerSurface": await compile("app/studio/_components/CodevalancheStudioComposerSurface.tsx"),
    "./codevalancheStudioComposerFollowUpQueueModel": await compile("app/studio/_components/codevalancheStudioComposerFollowUpQueueModel.ts"),
    "./codevalancheStudioFloatingMenuGeometry": await compile("app/studio/_components/codevalancheStudioFloatingMenuGeometry.ts"),
    "./codevalancheStudioMidRunMessageModel": await compile("app/studio/_components/codevalancheStudioMidRunMessageModel.ts"),
    "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts": "exports.stripCodevalancheVoiceTurnInstruction = (text) => text;",
    // Names a project from its folder, for another part of the shared module; the queue frame does not use it.
    "../../../lib/codevalanche/workspace/workspaceFolderName.ts": `exports.codevalancheWorkspaceNameFromFolder = ${unexpected("codevalancheWorkspaceNameFromFolder")};`,
    "./previewAnnotationDisplay": "exports.formatStudioChatPromptForDisplay = (body) => body;",
    "@/lib/localization/codevalancheStudioLocalization": translator,
    "../../../lib/localization/codevalancheStudioLocalization.ts": translator,
    "./containers/agentChatQueuedPromptOperations": queueLimit,
    "./containers/agentChatQueuedPromptOperations.ts": queueLimit,
    "@/components/ui/button": `
      const React = require("react");
      exports.Button = ({ variant, size, children, ...props }) => React.createElement("button", props, children);
    `,
    "lucide-react": "const React = require(\"react\"); module.exports = new Proxy({}, { get: (_target, name) => (props) => React.createElement(\"svg\", { \"data-icon\": String(name), \"aria-hidden\": \"true\", className: props && props.className }) });",
    // The icons moved to the library's own folder (26 Nov 2026).
    "@/components/ui/icons": CODEVALANCHE_ICON_STUB,
    // Drawn by the revision notice, another panel of the same file; the queue frame does not use it.
    "@/components/ui/decision-surface": "const React = require(\"react\"); exports.DecisionButton = ({ variant, children, ...props }) => React.createElement(\"button\", props, children);",
    "@/components/ui/banner": "const React = require(\"react\"); exports.Banner = ({ children }) => React.createElement(\"div\", null, children);",
    "@/app/studio/_components/runningAgentProgressModel": `exports.buildRunningAgentProgress = ${unexpected("buildRunningAgentProgress")};`,
    "@/lib/ui/interaction-styles": "exports.PLATFORM_FOCUS_RING_CLASS = \"\"; exports.PLATFORM_TRANSITION_COLORS_CLASS = \"\";",
    "@/app/studio/_components/workspaceRevisionNoticeModel": `exports.buildWorkspaceRevisionNoticePresentation = ${unexpected("buildWorkspaceRevisionNoticePresentation")};`,
    "./CodevalancheStudioCoordinationDiffPreview": `exports.CoordinationDiffPreview = ${unexpected("CoordinationDiffPreview")};`,
    // The composer's stacking, as the chat panel nests it: the banner stack
    // (goal rail, then the operational queue banner), then the composer form,
    // all in the chat column's flex column.
    entry: ts.transpileModule(`
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { QueuedFollowUpPanel, COMPOSER_RAIL_COLUMN_CLASS } from "panels";
      import { CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS } from "./codevalancheStudioChatPanelShared";
      const root = createRoot(document.getElementById("root"));
      const noop = () => {};
      const rows = [
        { id: "first", body: "Run the migration next", createdAt: "2026-10-12T10:00:00.000Z", attachments: [], queueDelivery: { state: "queued" } },
        { id: "second", body: "Then update the changelog", createdAt: "2026-10-12T10:01:00.000Z", attachments: [], queueDelivery: { state: "queued" } },
      ];
      globalThis.__queueFrameHarness = {
        render: () => root.render(React.createElement("div", { id: "chat", style: { display: "flex", flexDirection: "column" } },
          React.createElement("div", { "data-testid": "codevalanche-composer-banner-stack", className: "relative z-10 shrink-0 pt-3" },
            React.createElement("div", { "data-composer-banner-kind": "goal", className: COMPOSER_RAIL_COLUMN_CLASS },
              React.createElement("div", { "data-testid": "goal-card-probe", style: { height: "40px" } })),
            React.createElement("div", { "data-testid": "codevalanche-composer-operational-banner-stack" },
              React.createElement("div", { "data-composer-banner-kind": "queue" },
                React.createElement(QueuedFollowUpPanel, {
                  queuedPrompts: rows,
                  connectedAbove: false,
                  onRemoveQueuedPrompt: noop,
                  onMoveQueuedPrompt: noop,
                  onMakeQueuedPromptNext: noop,
                  onSteerQueuedPrompt: noop,
                  canSteerQueuedPrompt: true,
                  onEditQueuedPrompt: noop,
                  onClearQueuedPrompts: noop,
                })))),
          React.createElement("form", {
            "data-testid": "codevalanche-agent-composer",
            className: CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS + " relative z-10 shrink-0",
            style: { height: "72px" },
          }),
        )),
      };
    `, { compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
  }
  const factories = Object.entries(modules).map(([id, source]) => (
    `${JSON.stringify(id)}: function(module, exports, require, process) {\n${source}\n}`
  )).join(",\n")
  return `
    (() => {
      const factories = { ${factories} };
      const cache = {};
      const process = { env: { NODE_ENV: "development" } };
      function require(id) {
        if (!Object.hasOwn(factories, id)) throw new Error("Unexpected queue-frame test dependency: " + id);
        if (cache[id]) return cache[id].exports;
        const module = { exports: {} };
        cache[id] = module;
        factories[id](module, module.exports, require, process);
        return module.exports;
      }
      require("entry");
    })();
  `
}

declare global {
  var __queueFrameHarness: { render: () => void }
}
