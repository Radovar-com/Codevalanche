import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { readCodevalancheStudioSidebarSource } from "../helpers/readCodevalancheStudioSidebarSource.mts"
import { readCodevalancheStudioShellSource } from "../helpers/readCodevalancheStudioShellSource.mts"

import {
  CHAT_MODEL_PICKER_ROOT_WIDTH_PX,
  CHAT_MODEL_PICKER_SUBMENU_WIDTH_PX,
  resolveCodevalancheStudioModelPickerAnchor,
} from "../../app/studio/_components/codevalancheStudioModelPickerGeometry.ts"
import {
  resolveCodevalancheModelPickerHorizontalIntent,
} from "../../app/studio/_components/codevalancheStudioModelPickerKeyboard.ts"
import {
  resolveCodevalancheLogicalResizeDelta,
  resolveCodevalancheLogicalStartWidth,
} from "../../app/studio/_components/codevalancheStudioDirection.ts"
import {
  getCodevalancheStudioPanelPresence,
} from "../../app/studio/_components/codevalancheStudioPanelMotion.ts"

const REPO_ROOT = path.resolve(import.meta.dirname, "../..")

async function source(relativePath: string): Promise<string> {
  return readFile(path.join(REPO_ROOT, relativePath), "utf8")
}

test("model picker aligns to logical end and clamps root and submenu at both viewport edges", () => {
  const trigger = { left: 8, right: 48, top: 100, bottom: 132 }
  const viewport = { width: 390, height: 640 }

  // The menu uses at most half the window here and keeps its viewport gutter.
  assert.deepEqual(resolveCodevalancheStudioModelPickerAnchor({
    trigger,
    viewport,
    direction: "ltr",
  }), {
    direction: "ltr",
    maxHeight: 320,
    placement: "bottom",
    rootLeft: 12,
    submenuLeft: 12,
    top: 134,
  })
  assert.deepEqual(resolveCodevalancheStudioModelPickerAnchor({
    trigger,
    viewport,
    direction: "rtl",
  }), {
    direction: "rtl",
    maxHeight: 320,
    placement: "bottom",
    rootLeft: 12,
    submenuLeft: 168,
    top: 134,
  })

  const rightEdge = resolveCodevalancheStudioModelPickerAnchor({
    trigger: { left: 360, right: 388, top: 580, bottom: 612 },
    viewport,
    direction: "ltr",
  })
  assert.equal(rightEdge.rootLeft, 42, "Carbon is 336 wide (24 Nov 2026), still inside both gutters")
  assert.equal(rightEdge.submenuLeft, 12)
  assert.equal(rightEdge.placement, "top")
  assert.equal(rightEdge.maxHeight, 320)

  for (const anchor of [rightEdge]) {
    assert.ok(anchor.rootLeft >= 12)
    assert.ok(anchor.rootLeft + CHAT_MODEL_PICKER_ROOT_WIDTH_PX <= viewport.width - 12)
    assert.ok(anchor.submenuLeft >= 12)
    assert.ok(anchor.submenuLeft + CHAT_MODEL_PICKER_SUBMENU_WIDTH_PX <= viewport.width - 12)
  }
})

test("model picker clamps height when neither vertical side can fit the full surface", () => {
  const below = resolveCodevalancheStudioModelPickerAnchor({
    trigger: { left: 120, right: 160, top: 36, bottom: 68 },
    viewport: { width: 390, height: 112 },
    direction: "ltr",
  })
  assert.deepEqual(below, {
    direction: "ltr",
    maxHeight: 30,
    placement: "bottom",
    rootLeft: 12,
    submenuLeft: 12,
    top: 70,
  })

  const above = resolveCodevalancheStudioModelPickerAnchor({
    trigger: { left: 120, right: 160, top: 76, bottom: 108 },
    viewport: { width: 390, height: 120 },
    direction: "rtl",
  })
  assert.deepEqual(above, {
    direction: "rtl",
    maxHeight: 62,
    placement: "top",
    rootLeft: 42,
    submenuLeft: 168,
    top: 74,
  })
})

test("model picker horizontal arrows follow the visual submenu direction", () => {
  assert.equal(resolveCodevalancheModelPickerHorizontalIntent("ArrowRight", "ltr"), "open-submenu")
  assert.equal(resolveCodevalancheModelPickerHorizontalIntent("ArrowLeft", "ltr"), "close-submenu")
  assert.equal(resolveCodevalancheModelPickerHorizontalIntent("ArrowLeft", "rtl"), "open-submenu")
  assert.equal(resolveCodevalancheModelPickerHorizontalIntent("ArrowRight", "rtl"), "close-submenu")
  assert.equal(resolveCodevalancheModelPickerHorizontalIntent("ArrowDown", "rtl"), null)
})



test("sidebar and side-panel resize deltas follow logical inline direction", () => {
  assert.equal(resolveCodevalancheLogicalStartWidth({ clientX: 300, viewportWidth: 1280, direction: "ltr" }), 300)
  assert.equal(resolveCodevalancheLogicalStartWidth({ clientX: 980, viewportWidth: 1280, direction: "rtl" }), 300)
  assert.equal(resolveCodevalancheLogicalResizeDelta({ startX: 400, currentX: 460, direction: "ltr" }), 60)
  assert.equal(resolveCodevalancheLogicalResizeDelta({ startX: 880, currentX: 820, direction: "rtl" }), 60)
})

test("shared controls use logical spacing, alignment, and mirrored directional affordances", async () => {
  const [select, dropdown, dialog, alertDialog, switchSource, overlays] = await Promise.all([
    source("components/ui/select.tsx"),
    source("components/ui/dropdown-menu.tsx"),
    source("components/ui/dialog.tsx"),
    source("components/ui/alert-dialog.tsx"),
    source("components/ui/switch.tsx"),
    source("lib/ui/overlay-styles.ts"),
  ])

  assert.match(select, /ps-3 pe-8/)
  assert.match(select, /PLATFORM_OVERLAY_SELECTION_INDICATOR_CLASS/)
  assert.match(dropdown, /PLATFORM_OVERLAY_SELECTION_INDICATOR_CLASS/)
  assert.match(dropdown, /ms-auto[^"']*rtl:rotate-180/)
  assert.match(dropdown, /useCodevalancheTextDirection/)
  assert.match(select, /useCodevalancheTextDirection/)
  assert.match(dialog, /text-start/)
  // bc8ea0e07 made the close action the shared compact Button, still pinned
  // to the logical end edge. a003423427 added the localized fallback label.
  assert.match(dialog, /data-slot="dialog-close" aria-label=\{closeLabel \?\? studioT\('studio\.core\.close'\)\} className="absolute top-2 end-2"/)
  assert.match(alertDialog, /text-start/)
  assert.match(switchSource, /rtl:data-\[state=checked\]:-translate-x/)
  assert.match(overlays, /ps-3 pe-8/)
  assert.match(overlays, /PLATFORM_OVERLAY_SELECTION_INDICATOR_CLASS\s*=\s*"[^"]*\bend-3\b/)
  assert.match(overlays, /ms-auto/)
})

test("studio shell surfaces use logical edges and isolate technical text without forcing chat prose LTR", async () => {
  // The AI Context inspector drawer that used to be checked here was retired
  // with the AI Context feature (b562892d0, owner backlog item 19).
  const [shell, sidebar, resizeHandle, slashMenu, picker, pty, editor, chatMessage, chatMarkdownRenderers, chatMessageView] = await Promise.all([
    readCodevalancheStudioShellSource(),
    readCodevalancheStudioSidebarSource(),
    source("app/studio/_components/CodevalancheStudioSidebarResizeHandle.tsx"),
    source("app/studio/_components/CodevalancheStudioSlashCommandMenu.tsx"),
    source("app/studio/_components/CodevalancheStudioModelPicker.tsx"),
    source("app/studio/_components/CodevalancheStudioPtyTerminalSurface.tsx"),
    source("app/studio/_components/CodevalancheStudioCodeWorkspace.tsx"),
    source("app/studio/_components/CodevalancheStudioChatMessageBody.tsx"),
    source("app/studio/_components/codevalancheStudioAssistantMarkdownComponents.tsx"),
    source("app/studio/_components/CodevalancheStudioChatMessageView.tsx"),
  ])

  // The content area (owner, 14 Oct 2026: panes beside the conversation) keeps
  // logical edges: the collapsed sidebar's gutter, the region's gap and the
  // narrow window's overlay sit on inline edges, and panes and dividers are
  // placed by inline-start offsets, so a right-to-left window mirrors them.
  const paneWorkspace = await source("app/studio/_components/CodevalancheStudioPaneWorkspace.tsx")
  const paneHost = await source("app/studio/_components/CodevalancheStudioPaneHost.tsx")
  assert.match(shell, /<CodevalancheStudioPaneWorkspace/)
  assert.match(paneWorkspace, /"ps-4"/)
  assert.match(paneWorkspace, /relative my-4 ms-2 shrink-0/)
  assert.match(paneWorkspace, /absolute inset-y-4 end-0 z-20/)
  assert.match(paneWorkspace, /insetInlineStart: -CODEVALANCHE_PANE_LAYOUT_LIMITS\.gap/)
  assert.match(paneHost, /insetInlineStart: formatCodevalanchePaneAffine\(frame\.x\)/)
  assert.doesNotMatch(paneWorkspace + paneHost, /\b(?:left|right):/)
  assert.equal(
    getCodevalancheStudioPanelPresence("side", false, true).className,
    "pointer-events-none translate-x-1 opacity-0 rtl:-translate-x-1",
  )
  assert.match(resizeHandle, /end-0/)
  // 31 Oct 2026 sidebar cards: the card's hover Pin and ⋯ sit on the logical end edge and take the place of
  // its state there, so a title never runs under them; the sheet places everything by inline edges.
  const sidebarCards = await source("app/studio-sidebar-cards.css")
  assert.match(await source("app/studio/_components/CodevalancheStudioConversationRow.tsx"), /className="cv-sbc-acts"/)
  assert.match(sidebarCards, /\.cv-sbc-acts \{[^}]*inset-inline-end: calc\(var\(--cv-u\) \* 5\);/)
  assert.match(sidebarCards, /\.cv-sbc-wrap:hover \.cv-sbc-rt/)
  assert.doesNotMatch(sidebarCards, /(?:^|[\s;{])(?:left|right|margin-left|margin-right|padding-left|padding-right)\s*:/m)
  assert.match(slashMenu, /start-0/)
  assert.match(picker, /dir=\{anchor\.direction\}/)
  assert.match(picker, /maxHeight: `\$\{anchor\.maxHeight\}px`/)
  assert.match(picker, /data-codevalanche-model-picker-item="true"/)
  // Carbon (24 Nov 2026): no chevron to open; ArrowRight/ArrowLeft from a row
  // move to the next/previous tab of the rail, mirrored in a right-to-left window.
  assert.match(picker, /const step = \(event\.key === "ArrowRight"\) === \(\(anchor\?\.direction \?\? "ltr"\) === "ltr"\) \? 1 : -1/)

  assert.match(pty, /dir="ltr"/)
  assert.match(editor, /dir="ltr"/)
  // f99fbce2f (H-L2-14): chat prose takes its direction from its own text
  // (dir="auto"), and only code -- inline code, code blocks and a serialized
  // document -- is isolated LTR. No prose element is ever forced LTR.
  assert.match(chatMessage, /import \{[^}]*\bCodevalancheStudioAssistantParagraph\b[^}]*\} from "\.\/CodevalancheStudioChatMessageView"/)
  assert.match(chatMarkdownRenderers, /p:\s*CodevalancheStudioAssistantParagraph/, "native Markdown paragraphs must render through the shared leaf")
  assert.match(chatMessageView, /export function CodevalancheStudioAssistantParagraph\b[\s\S]*?return <p dir="auto"/, "the shared paragraph keeps content-driven direction")
  const chatPresentation = [chatMessage, chatMarkdownRenderers, chatMessageView].join("\n")
  assert.match(chatPresentation, /<p dir="auto"/)
  assert.match(chatMarkdownRenderers, /<li dir="auto"/)
  assert.doesNotMatch(chatPresentation, /<(?:p|li|h[1-6]|blockquote|th|td)\b[^>]*\bdir="ltr"/)
  const ltrElements = [...chatPresentation.matchAll(/<(\w+)\s+dir="ltr"([^>]*)>/g)]
  assert.ok(ltrElements.length > 0)
  for (const [element, tag, attributes] of ltrElements) {
    assert.ok(
      (tag === "code" || tag === "pre" || tag === "span") && /\bfont-mono\b|\bcv-agent-code-block\b/.test(attributes ?? ""),
      `only code is forced LTR in a chat message: ${element}`,
    )
  }
})

test("the terminal's tab row scrolls inside its width while menus stay viewport bounded", async () => {
  // The terminal has one header row (owner, 12 Oct 2026); a second shell adds
  // a tab row that scrolls instead of wrapping. The command runner's wrapping
  // action row went with the bottom panel.
  const [terminal, terminalHeader, slashMenu] = await Promise.all([
    source("app/studio/_components/CodevalancheStudioPtyTerminalSurface.tsx"),
    source("app/studio/_components/CodevalancheStudioTerminalDisplayMenu.tsx"),
    source("app/studio/_components/CodevalancheStudioSlashCommandMenu.tsx"),
  ])

  // Owner, 14 Oct 2026: the sessions are the Terminal pane's tabs, in its one header row.
  // 5fd7e9977: that row is the shared Tabs (role="tablist", flex min-w-0), scrolled by the terminal.
  assert.match(terminal, /<CodevalancheStudioTerminalPaneHeader\b/)
  assert.match(terminalHeader, /<Tabs\b[^>]*?testId="codevalanche-studio-pty-tabs"\s+className="[^"]*\boverflow-x-auto\b[^"]*"/)
  assert.match(await source("components/ui/tabs.tsx"), /role="tablist"[\s\S]*?className=\{cn\("relative flex min-w-0 items-center"\s*,/)
  assert.match(slashMenu, /max-w-\[var\(--cv-size-slash-command-menu-max-w\)\]/)
  assert.match(await source("app/design-tokens.css"), /--cv-size-slash-command-menu-max-w:\s*calc\(100vw - 2rem\);/)
})

test("a preferred side holds while it leaves a usable menu, and gives way to the roomier side when it would squeeze the menu", () => {
  // The new-task composer asks for "bottom". Mid-window it keeps that side.
  const roomy = resolveCodevalancheStudioModelPickerAnchor({
    trigger: { left: 300, right: 340, top: 300, bottom: 332 }, viewport: { width: 1_280, height: 800 }, direction: "ltr", side: "bottom",
  })
  assert.equal(roomy.placement, "bottom")
  assert.equal(roomy.maxHeight, 400)
  // On a 640x720 window the same trigger sits near the bottom: forcing "bottom"
  // left a 10.75 px menu (complement, 4 Oct 2026). It opens upward instead.
  const cramped = resolveCodevalancheStudioModelPickerAnchor({
    trigger: { left: 29, right: 69, top: 663, bottom: 695.25 }, viewport: { width: 640, height: 720 }, direction: "rtl", side: "bottom",
  })
  assert.equal(cramped.placement, "top")
  assert.ok(cramped.maxHeight >= 212, `the menu keeps room for search, Auto and rows: ${cramped.maxHeight}`)
  // A preferred "top" on a trigger near the top gives way downward the same way.
  const nearTop = resolveCodevalancheStudioModelPickerAnchor({
    trigger: { left: 300, right: 340, top: 40, bottom: 72 }, viewport: { width: 1_280, height: 800 }, direction: "ltr", side: "top",
  })
  assert.equal(nearTop.placement, "bottom")
})
