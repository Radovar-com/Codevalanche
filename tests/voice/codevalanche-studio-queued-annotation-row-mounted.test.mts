/**
 * LOT E — E2 (D-8): A QUEUED ANNOTATION READS LIKE THE TURN IT WILL SEND.
 *
 * Since B2, an annotation sent while the agent works waits in the server's
 * queue as a row of the composer's list. Its body is the whole evidence prompt
 * the agent needs (the words, then each marked element's page, route,
 * selector, box and styles), and the list previewed a row as its raw body with
 * the whitespace collapsed, so the row read "make this red The person marked
 * this element on the page for this message: [1] h1 … - Route: / - Selector:
 * main > h1 - Box: …". The transcript reads the same prompt back as the words
 * and one label per element (`formatStudioChatPromptForDisplay`); the queued
 * row now goes through that same formatter.
 *
 * Mounted in Chromium: the REAL `QueuedFollowUpPanel`, its queue model and menu
 * geometry, the real display formatter and the modules it reads, and the real
 * English copy. The row's body is built by the real annotation builders, as the
 * composer builds it. Only modules this row does not reach are stood in for.
 */
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"

import { build } from "esbuild"
import { chromium } from "@playwright/test"

import {
  buildCodevalanchePreviewAnnotationChip,
  buildCodevalanchePreviewAnnotationTurnPrompt,
} from "../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../helpers/localizedTexts.mts"
import { buildCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { codevalancheSharedSurfaceStandIns } from "../_helpers/codevalancheSharedSurfaceStandIns.mts"

function annotationTurnBody(): string {
  const chip = buildCodevalanchePreviewAnnotationChip({
    id: "chip-1",
    evidence: {
      ariaLabel: null,
      className: "hero-title",
      componentId: null,
      id: null,
      pageRoute: "/",
      previewKey: "ws|launch-1|http://127.0.0.1:5173",
      rect: { height: 72, left: 120, top: 200, width: 640 },
      role: null,
      selector: "main > h1",
      sourceBinding: null,
      style: { backgroundColor: null, color: "rgb(15, 23, 42)", fontFamily: "Inter", fontSize: "48px", fontWeight: "700", lineHeight: "56px" },
      tagName: "h1",
      text: "A little less on your mind.",
      viewport: { devicePixelRatio: 1, height: 800, scrollX: 0, scrollY: 0, width: 1280 },
    },
    previewKey: "ws|launch-1|http://127.0.0.1:5173",
    pageUrl: "http://127.0.0.1:5173/",
    createdAt: "2026-09-25T10:00:00.000Z",
  })
  return buildCodevalanchePreviewAnnotationTurnPrompt({ message: "make this red", chips: [chip], attachedImageNumbers: [1] })
}

test("mounted: a queued annotation row reads as its words and its element, never as its evidence", async (t) => {
  const body = annotationTurnBody()
  // The body really is the agent's evidence prompt, or this proves nothing.
  assert.match(body, /- selector: main > h1/u)
  assert.match(body, /- route: \//u)

  const launch = chromium.launch({ headless: true })
  t.after(async () => (await launch).close())
  const [browser, stylesheet, script] = await Promise.all([launch, motionRegressionCss(), buildBundle()])
  const page = await browser.newPage({ viewport: { width: 600, height: 700 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent("<div id=\"root\"></div>")
  await page.addStyleTag({ content: stylesheet })
  await page.addScriptTag({ content: script })
  assert.deepEqual(errors, [], "the real components load")
  await page.evaluate((rows) => globalThis.__queuedAnnotationHarness.render(rows), [
    { id: "annotation", body, createdAt: "2026-09-25T10:01:00.000Z", attachments: [{ localId: "attachment-1", fileName: "marked.png", mimeType: "image/png", sizeBytes: 24, kind: "image", previewUrl: "data:image/png;base64,AA==", status: "ready", error: null }] },
    { id: "plain", body: "Also update\n\nthe README", createdAt: "2026-09-25T10:02:00.000Z", attachments: [] },
  ])
  const rows = page.getByTestId("studio-queued-follow-up-row")
  await rows.first().waitFor()
  assert.deepEqual(errors, [])

  const preview = (index: number) => rows.nth(index).locator("p[title]")
  const annotationText = (await preview(0).textContent())?.trim()
  assert.equal(annotationText, "make this red [1] h1 \"A little less on your mind.\"",
    "the words, then the element's label, as the transcript shows the sent turn")
  assert.equal(await preview(0).getAttribute("title"), annotationText, "the tooltip says the same")
  for (const evidence of ["Selector:", "Route:", "Page:", "Box:", "Styles:", "marked this element", "attached image"]) {
    assert.ok(!annotationText?.includes(evidence), `RETIRED: the row showed the agent's evidence (${evidence})`)
  }
  assert.equal((await preview(1).textContent())?.trim(), "Also update the README", "an ordinary follow-up reads as written")

  const annotationRow = rows.first()
  const state = annotationRow.getByTestId("studio-queued-follow-up-state")
  assert.equal(await state.textContent(), "Queued", "durable delivery state remains available to assistive technology")
  const statePresentation = await state.evaluate((element) => ({
    assistiveOnly: element.classList.contains("sr-only"),
  }))
  assert.equal(statePresentation.assistiveOnly, true, "the row no longer spends visible width on a Queued badge")
  const attachmentCount = annotationRow.getByTestId("studio-queued-follow-up-attachment-count")
  assert.equal(await attachmentCount.textContent(), "1 attachment", "queued attachment data remains represented")
  assert.equal(await attachmentCount.evaluate((element) => element.classList.contains("sr-only")), true,
    "attachment count remains available to assistive technology without a visible badge")
  // Owner mockup, 24 Oct 2026: a queued row has no Steer of its own; the one
  // Send decides. RETIRED HERE: a per-row Steer, disabled for a row with files.
  assert.equal(await annotationRow.getByTestId("studio-queued-follow-up-steer").count(), 0)
  assert.equal(await annotationRow.locator('[data-icon="GripVertical"]').count(), 0, "the extra row grip is removed")

  for (const width of [390, 640, 900, 1440]) {
    await page.setViewportSize({ width, height: 700 })
    const geometry = await page.evaluate(() => {
      const composer = document.querySelector<HTMLElement>('[data-testid="codevalanche-agent-composer"]')!
      const queue = document.querySelector<HTMLElement>('[data-testid="studio-queue-frame"]')!
      const row = document.querySelector<HTMLElement>('[data-testid="studio-queued-follow-up-row"]')!
      const composerBox = composer.getBoundingClientRect()
      const queueBox = queue.getBoundingClientRect()
      return {
        widthDifference: composerBox.width - queueBox.width,
        sideGapDifference: Math.abs((queueBox.left - composerBox.left) - (composerBox.right - queueBox.right)),
        rowNoHorizontalOverflow: row.scrollWidth <= row.clientWidth + 1,
      }
    })
    assert.ok(geometry.sideGapDifference <= 1,
      `the queue frame must sit centred over the composer at ${width}px, side gaps differ by ${geometry.sideGapDifference}px`)
    assert.ok(geometry.widthDifference >= 15 && geometry.widthDifference <= 25,
      `the queue frame must stay 16-24 CSS px narrower at ${width}px, got ${geometry.widthDifference}px`)
    assert.equal(geometry.rowNoHorizontalOverflow, true, `row actions stay inside the queue at ${width}px`)
  }

  await page.evaluate(() => { document.documentElement.style.fontSize = "28px" })
  await page.setViewportSize({ width: 390, height: 700 })
  const largeFontGeometry = await page.evaluate(() => {
    const composer = document.querySelector<HTMLElement>('[data-testid="codevalanche-agent-composer"]')!
    const queue = document.querySelector<HTMLElement>('[data-testid="studio-queue-frame"]')!
    const row = document.querySelector<HTMLElement>('[data-testid="studio-queued-follow-up-row"]')!
    return {
      widthDifference: composer.getBoundingClientRect().width - queue.getBoundingClientRect().width,
      rowNoHorizontalOverflow: row.scrollWidth <= row.clientWidth + 1,
    }
  })
  assert.ok(largeFontGeometry.widthDifference >= 15 && largeFontGeometry.widthDifference <= 25,
    `large-font queue frame difference was ${largeFontGeometry.widthDifference}px`)
  assert.equal(largeFontGeometry.rowNoHorizontalOverflow, true)
})

// ── the Chromium bundle ─────────────────────────────────────────────────────

async function buildBundle(): Promise<string> {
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
  const unexpected = (name: string) => `() => { throw new Error("Queued annotation must not call ${name}"); }`
  const queueLimit = "exports.STUDIO_CHAT_QUEUED_PROMPT_LIMIT = 8;"
  // Compile the actual development runtime once, without walking both
  // development and production React distributions with the TS checker.
  const runtime = build({
    stdin: {
      contents: 'export * as react from "react"; export * as jsx from "react/jsx-runtime"; export * as dom from "react-dom"; export * as client from "react-dom/client"',
      resolveDir: import.meta.dirname,
    },
    define: { "process.env.NODE_ENV": '"development"' },
    globalName: "queueReact",
    bundle: true, charset: "utf8",
    write: false,
  })
  const bundle = buildCodevalancheChromiumBundle({
    stubsBySpec: {
      ...codevalancheSharedSurfaceStandIns(),
      "react": "module.exports = queueReact.react;",
      "react/jsx-runtime": "module.exports = queueReact.jsx;",
      "react-dom": "module.exports = queueReact.dom;",
      "react-dom/client": "module.exports = queueReact.client;",
      "node:crypto": "exports.randomBytes = " + unexpected("envelope creation"),
      "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts": "exports.stripCodevalancheVoiceTurnInstruction = (text) => text;",
      "@/components/ui/button": `
        const React = require("react");
        exports.Button = ({ variant, size, children, ...props }) => React.createElement("button", props, children);
      `,
      "lucide-react": "const React = require(\"react\"); module.exports = new Proxy({}, { get: (_target, name) => (props) => React.createElement(\"svg\", { \"data-icon\": String(name), \"aria-hidden\": \"true\", className: props && props.className }) });",
      // The icons moved to the library's own folder (26 Nov 2026).
      "@/components/ui/icons": "module.exports = require(\"lucide-react\");",
      // Drawn by other panels of the same file; a queued row does not use them.
      "@/components/ui/banner": "const React = require(\"react\"); exports.Banner = ({ children }) => React.createElement(\"div\", null, children);",
      "@/components/ui/decision-surface": "const React = require(\"react\"); exports.DecisionButton = ({ variant, children, ...props }) => React.createElement(\"button\", props, children);",
      "@/app/studio/_components/runningAgentProgressModel": `exports.buildRunningAgentProgress = ${unexpected("buildRunningAgentProgress")};`,
      "@/lib/ui/interaction-styles": "exports.PLATFORM_FOCUS_RING_CLASS = \"\"; exports.PLATFORM_TRANSITION_COLORS_CLASS = \"\";",
      "@/app/studio/_components/workspaceRevisionNoticeModel": `
        exports.buildWorkspaceRevisionNoticePresentation = ${unexpected("buildWorkspaceRevisionNoticePresentation")};
        exports.getCoordinationActionLabel = ${unexpected("getCoordinationActionLabel")};
        exports.selectCoordinationDiffPreviews = ${unexpected("selectCoordinationDiffPreviews")};
      `,
      "./CodevalancheStudioCoordinationDiffPreview": `exports.CoordinationDiffPreview = ${unexpected("CoordinationDiffPreview")};`,
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": translator,
      "app/studio/_components/containers/agentChatQueuedPromptOperations": queueLimit,
    },
    entry: `
      globalThis.process.env.NODE_ENV = "development";
      const React = require("react");
      const { createRoot } = require("react-dom/client");
      const { QueuedFollowUpPanel } = require("@/app/studio/_components/CodevalancheStudioChatCoordinationPanels");
      const root = createRoot(document.getElementById("root"));
      const noop = () => {};
      globalThis.__queuedAnnotationHarness = {
        render: (rows) => root.render(React.createElement(React.Fragment, null,
          React.createElement("form", {
            "data-testid": "codevalanche-agent-composer",
            className: "mx-auto w-[calc(100%-2*var(--codevalanche-density-chat-gutter-x))] max-w-[680px] sm:w-[calc(100%-2*var(--codevalanche-density-chat-gutter-x-lg))]",
            style: { height: "72px" },
          }),
          React.createElement(QueuedFollowUpPanel, {
            queuedPrompts: rows,
            connectedAbove: false,
            onRemoveQueuedPrompt: noop,
            onMoveQueuedPrompt: noop,
            onMakeQueuedPromptNext: noop,
            onEditQueuedPrompt: noop,
            onClearQueuedPrompts: noop,
          }),
        )),
      };
      globalThis.__ready = true;
    `,
  })
  const [react, script] = await Promise.all([runtime, bundle])
  return react.outputFiles[0]!.text + "\n" + script
}

declare global {
  var __queuedAnnotationHarness: {
    render: (rows: Array<{ id: string; body: string; createdAt: string; attachments: unknown[] }>) => void
  }
  var __ready: boolean | undefined
}
