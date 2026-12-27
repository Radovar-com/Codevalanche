"use client"

import { invokeCaptionAction } from "../../../lib/generated/contracts/desktop-host/index.ts"
import { FullscreenLayer } from "@/components/ui/dialog"

import { DialogSurface } from "@/components/ui/dialog"

import { Button } from "@/components/ui/button"
import { openCodevalancheDesktopExternalWithBrowserFallback, resolveCodevalancheDesktopExternalHost } from "@/lib/desktop/codevalancheDesktopHostContract"

import {
  type CSSProperties,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react"
import { createPortal } from "react-dom"
import { useCodevalancheNavigationAvailability } from "./useCodevalancheNavigationAvailability"
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  PanelLeft,
} from "@/components/ui/icons"
import { CODEVALANCHE_STUDIO_DESKTOP_MENU_LAYOUT, CODEVALANCHE_STUDIO_DESKTOP_MENU_RETIRED_ACTIONS, CODEVALANCHE_STUDIO_DESKTOP_MENU_SUBMENUS, CODEVALANCHE_STUDIO_PROJECT_TAB_CHORDS } from "./codevalancheStudioDesktopMenuLayout.ts"
import { CodevalancheStudioProjectTabMenuContext } from "./codevalancheStudioProjectTabMenuContext.ts"
import {
  translateCodevalancheStudio as studioT,
  type CodevalancheStudioLocaleKey, // Lot G — G1 (UI-05b)
} from "@/lib/localization/codevalancheStudioLocalization"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  formatCodevalancheKeyboardShortcutById,
  listCodevalancheKeyboardShortcuts,
  resolveCodevalancheKeyboardPlatform,
  type CodevalancheKeyboardPlatform,
  type CodevalancheKeyboardShortcutRow,
} from "@/lib/ui/keyboard-shortcuts.ts"
import { useCodevalancheKeymap } from "@/lib/ui/codevalancheKeymapRuntime.ts"
import { applyCodevalancheKeyboardKeymapToRows } from "@/lib/ui/keyboard-keymap.ts"
import {
  formatCodevalancheDesktopReleaseDate,
  getCodevalancheDesktopBuildInfoFromGlobal,
  type CodevalancheDesktopBuildInfo,
} from "@/lib/desktop/codevalancheDesktopBuildInfoClient"
import {
  CodevalancheWindowControlsButtons,
  useCodevalancheWindowControlsModel,
} from "./CodevalancheWindowControls"
import { useCodevalancheRestartGate } from "@/app/studio/_components/useCodevalancheRestartGate"
import {
  isCodevalancheSidecarRestartAccepted,
  resolveCodevalancheSidecarRestartAnswer,
} from "./codevalancheStudioRestartGateModel.ts"

export type CodevalancheStudioDesktopMenuAction =
  | "new-chat"
  | "open-folder"
  | "shortcuts"
  | "settings"
  | "exit"
  | "toggle-sidebar"
  | "toggle-terminal"
  | "open-terminal"
  | "toggle-file-tree"
  | "open-browser-tab"
  | "reload-browser-page"
  | "toggle-side-panel"
  | "find"
  | "previous-chat"
  | "next-chat"
  | "back"
  | "forward"
  | "provide-feedback"
  | "check-for-updates"
  | "restart-sidecar"
  | "about"

const CODEVALANCHE_STUDIO_DESKTOP_MENU_GROUPS: Array<{
  label: string
  items: Array<
    | {
      kind: "item"
      label: string
      action: CodevalancheStudioDesktopMenuAction
      /** A rebindable row: the hint prints the chord the user actually has. */
      shortcutId?: string
      /** A chord the platform already honours. Printed, never bound here. */
      legend?: string
    }
    | { kind: "separator" }
  >
}> = [
  {
    label: "File",
    items: [
      { kind: "item", label: "New Chat", action: "new-chat", shortcutId: "menu-new-chat" },
      { kind: "item", label: "Open Folder", action: "open-folder", shortcutId: "menu-open-folder" },
      { kind: "separator" },
      { kind: "item", label: "Settings", action: "settings", shortcutId: "menu-settings" },
      { kind: "separator" },
      // H92: File had no way out of the application, so on Windows — where no
      // native menu is installed and THIS is the menu — the caption X was the
      // only door. `Alt+F4` is a LEGEND, not a binding: it is the chord Windows
      // already honours on the caption button, and it is deliberately not a
      // `shortcutId`, because a rebindable row would have to exist in the
      // keymap and in every settings locale bundle. The shell's own template
      // ships the same label and the same legend with no `row_id`
      // (desktop/src-tauri/src/menu/mod.rs).
      { kind: "item", label: "Exit", action: "exit", legend: "Alt+F4" },
    ],
  },
  {
    label: "Edit",
    items: [
      { kind: "item", label: "Find", action: "find", shortcutId: "menu-find" },
    ],
  },
  {
    label: "View",
    items: [
      { kind: "item", label: "Toggle Sidebar", action: "toggle-sidebar", shortcutId: "menu-toggle-sidebar" },
      { kind: "item", label: "Toggle Terminal", action: "toggle-terminal", shortcutId: "menu-toggle-terminal" },
      { kind: "item", label: "Toggle Side Panel", action: "toggle-side-panel", shortcutId: "menu-toggle-side-panel" },
      { kind: "separator" },
      { kind: "item", label: "Open Browser Tab", action: "open-browser-tab", shortcutId: "side-panel-browser" },
      { kind: "item", label: "Open Terminal", action: "open-terminal", shortcutId: "menu-open-terminal" },
    ],
  },
  {
    label: "Window",
    items: [
      { kind: "item", label: "Back", action: "back", shortcutId: "menu-back" },
      { kind: "item", label: "Forward", action: "forward", shortcutId: "menu-forward" },
      { kind: "separator" },
      { kind: "item", label: "Previous Chat", action: "previous-chat", shortcutId: "menu-previous-chat" },
      { kind: "item", label: "Next Chat", action: "next-chat", shortcutId: "menu-next-chat" },
    ],
  },
  {
    label: "Help",
    items: [
      { kind: "item", label: "Keyboard Shortcuts", action: "shortcuts", shortcutId: "open-shortcuts" },
      { kind: "item", label: "Provide Feedback", action: "provide-feedback" },
      { kind: "item", label: "Check for Updates", action: "check-for-updates" },
      // The row the shell's own `studio-service-stopped.html` sends the user
      // to. Owner decision 2026-09-21: when the sidecar's restart budget is
      // spent the window STAYS OPEN and the page says "Restart it from
      // Help ▸ Restart Sidecar, or close and reopen the app." On Windows no
      // native menu is installed (desktop/src-tauri/src/lib.rs), so THIS is
      // that menu — and until the shell grew `sidecar_request_restart` there
      // was no route for the row, which is why it was missing. The label is
      // byte-identical to the shell template's `help-restart-sidecar`
      // (desktop/src-tauri/src/menu/mod.rs); no `shortcutId` and no legend, for
      // the template's own reason: a recovery affordance does not need a chord,
      // and an accidental one on a wedged machine is the last thing anybody
      // wants.
      { kind: "item", label: "Restart Sidecar", action: "restart-sidecar" },
      { kind: "separator" },
      { kind: "item", label: "About Codevalanche", action: "about" },
    ],
  },
]

/**
 * Lot G — G1 (UI-05b): what the menu SHOWS, in the reader's language. The
 * table above keeps the shell template's English labels byte for byte:
 * `desktop/src-tauri/tests/electron_parity.rs` compares it with the native
 * menu, and the tests read it as data. The row a person sees is found by its
 * action (and a group by its English label), never by translating the label.
 */
const CODEVALANCHE_STUDIO_DESKTOP_MENU_GROUP_KEYS: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  File: "studio.controls.menu.file",
  Edit: "studio.controls.menu.edit",
  View: "studio.controls.menu.view",
  Window: "studio.controls.menu.window",
  Help: "studio.controls.menu.help",
}

const CODEVALANCHE_STUDIO_DESKTOP_MENU_ITEM_KEYS = {
  "new-chat": "studio.controls.menu.newChat",
  "open-folder": "studio.controls.menu.openFolder",
  shortcuts: "studio.core.keyboardShortcuts",
  settings: "studio.controls.menu.settings",
  exit: "studio.controls.menu.exit",
  "toggle-sidebar": "studio.controls.menu.toggleSidebar",
  "toggle-terminal": "studio.controls.menu.toggleTerminal",
  "open-terminal": "studio.controls.menu.openTerminal",
  "toggle-file-tree": "studio.controls.menu.toggleFileTree",
  "open-browser-tab": "studio.controls.menu.openBrowserTab",
  "reload-browser-page": "studio.controls.menu.reloadBrowserPage",
  "toggle-side-panel": "studio.controls.menu.toggleSidePanel",
  find: "studio.controls.menu.find",
  "previous-chat": "studio.controls.menu.previousChat",
  "next-chat": "studio.controls.menu.nextChat",
  back: "studio.controls.menu.back",
  forward: "studio.controls.menu.forward",
  "provide-feedback": "studio.controls.menu.provideFeedback",
  "check-for-updates": "studio.controls.menu.checkForUpdates",
  "restart-sidecar": "studio.controls.menu.restartSidecar",
  about: "studio.controls.menu.about",
} as const satisfies Record<CodevalancheStudioDesktopMenuAction, CodevalancheStudioLocaleKey>

// Lot G — G1 (UI-05b)
function formatCodevalancheStudioDesktopMenuGroupLabel(label: string): string {
  const key = CODEVALANCHE_STUDIO_DESKTOP_MENU_GROUP_KEYS[label]
  return key ? studioT(key) : label
}

// Web/dev fallback only. The desktop build's REAL version and release date come
// from the preload build-info bridge at runtime; these env values (usually
// unset) are a last resort so we never render an invented version literal.
const CODEVALANCHE_STUDIO_ABOUT_FALLBACK_VERSION = (process.env.NEXT_PUBLIC_CODEVALANCHE_DESKTOP_VERSION || "").trim()
const CODEVALANCHE_STUDIO_ABOUT_FALLBACK_RELEASED = (process.env.NEXT_PUBLIC_CODEVALANCHE_DESKTOP_RELEASED || "").trim()
const CODEVALANCHE_STUDIO_ABOUT_COMPANY = "Radovar"

const codevalancheStudioDesktopDragStyle = {
  WebkitAppRegion: "drag",
} as CSSProperties & { WebkitAppRegion: "drag" }

const codevalancheStudioDesktopNoDragStyle = {
  WebkitAppRegion: "no-drag",
} as CSSProperties & { WebkitAppRegion: "no-drag" }

/**
 * File ▸ Exit — THE SAME DOOR THE CAPTION X USES.
 *
 * `windowControls.close` is the bridge's call to the shell command the close
 * button already invokes (`window_close`, desktop/src-tauri/src/window/
 * controls.rs). That command calls `close()` on the Studio window, which is a
 * close REQUEST: the shell's `CloseRequested` → `Destroyed` teardown runs, so
 * the auxiliary windows are destroyed, the authorities are shut down and the
 * job object the sidecar tree lives in is closed. Nothing new is added to the
 * IPC surface — the command is already registered and already allow-listed.
 *
 * Read off the bridge rather than through `useCodevalancheWindowControlsModel`
 * ON PURPOSE: that model empties its button list wherever the OS paints the
 * caption itself, and this row has to work there too. Where the bridge is
 * absent there is no menu either — the whole nav sits behind `isNativeWindow`.
 */
function requestCodevalancheStudioDesktopExit() {
  const close = (window as Window & {
    codevalancheDesktop?: { windowControls?: { close?: () => Promise<unknown> } }
  }).codevalancheDesktop?.windowControls?.close
  if (typeof close !== "function") return
  void invokeCaptionAction("close", { close }).catch(() => {})
}

/**
 * Help ▸ Restart Sidecar — the row the shell's own stopped-service page names.
 *
 * Owner decision 2026-09-21: when the sidecar's restart budget is spent the
 * application stays open and the loopback proxy answers the navigation with
 * `studio-service-stopped.html`, which tells the user to restart the service
 * from this row. On Windows the native menu is installed nowhere, so this
 * titlebar is the only Help menu there is.
 *
 * `windowControls.restartSidecar` is the bridge's call to
 * `sidecar_request_restart`, a SHELL command — registered in the invoke
 * handler, enumerated in `build.rs` and in `permissions/desktop-host.toml`, and
 * guarded by the same window-label + bound-origin re-check every other
 * desktop-host command runs. It reaches `menu::restart_sidecar`, the exact
 * function the native Help row calls, so the two surfaces cannot drift.
 *
 * NOTHING IS AWAITED BY THE MENU. A row that blocked the UI on a shell round
 * trip would freeze the one surface that still works when the transport does
 * not, so the answer is read in a continuation and a failure is swallowed, the
 * way the Exit helper swallows one.
 *
 * L2-E — A HEALTHY SERVICE IS ASKED ABOUT, NOT IGNORED. A service that is down
 * is recovered at once, with no question, exactly as before: the shell puts the
 * workspace back on screen itself. A service that is running normally used to
 * be answered with silence. The shell now answers it with a one-time ticket,
 * and `askFirst` puts the question to the person; only their "Restart now"
 * calls this again with `confirmation`, which is the one request that restarts
 * a healthy service. What the answer means is decided by the shared model, not
 * spelled out here.
 */
function requestCodevalancheStudioDesktopSidecarRestart(input: {
  confirmation?: string
  askFirst: (confirmation: string) => void
  /** H104: the shell's answer, so a confirmed restart can tell whether it happened. */
  onAnswer?: (answer: unknown) => void
}) {
  const restartSidecar = (window as Window & {
    codevalancheDesktop?: { windowControls?: { restartSidecar?: (confirmation?: string) => Promise<unknown> } }
  }).codevalancheDesktop?.windowControls?.restartSidecar
  // Answered once: the shell's answer, or nothing when there was none.
  let answered = false
  const answerOnce = (answer: unknown) => {
    if (answered) return
    answered = true
    input.onAnswer?.(answer)
  }
  if (typeof restartSidecar !== "function") {
    answerOnce(null)
    return
  }
  void restartSidecar(input.confirmation)
    .then((answer) => {
      answerOnce(answer)
      const next = resolveCodevalancheSidecarRestartAnswer(answer)
      if (next.kind === "ask") input.askFirst(next.confirmation)
    })
    .catch(() => {})
    .finally(() => answerOnce(null))
}

export function CodevalancheStudioDesktopTitleBar(input: {
  isConversationSidebarCollapsed: boolean
  /** False in a browser tab: no OS window, so no menu bar and no caption gutters. */
  isNativeWindow: boolean
  onAction: (action: CodevalancheStudioDesktopMenuAction) => void
  onToggleSidebar?: () => void
  /** "tabs": with the new bar this row is gone; its menu and window buttons sit in the tab bar. */
  placement?: "row" | "tabs"
}) {
  const [isAboutOpen, setIsAboutOpen] = useState(false)
  // Back and Forward grey out when there is provably nowhere to go. Unknown
  // leaves them enabled — see the hook.
  const history = useCodevalancheNavigationAvailability()
  const [buildInfo, setBuildInfo] = useState<CodevalancheDesktopBuildInfo | null>(null)
  const [keyboardPlatform, setKeyboardPlatform] = useState<CodevalancheKeyboardPlatform>("other")
  // The menu hints print the chord the user actually has, override included.
  const keyboardRows = applyCodevalancheKeyboardKeymapToRows(listCodevalancheKeyboardShortcuts(), useCodevalancheKeymap())
  // Null everywhere the renderer does not draw the controls: a browser tab, the
  // Electron shell (the OS paints them), and the macOS shell (traffic lights).
  const windowControlsModel = useCodevalancheWindowControlsModel()
  // L2-E: the question Help ▸ Restart Sidecar asks about a healthy service —
  // the same shared gate the update surfaces use, so running tasks are named
  // the same way.
  const restartGate = useCodevalancheRestartGate()
  useEffect(() => {
    setKeyboardPlatform(resolveCodevalancheKeyboardPlatform(typeof navigator === "undefined" ? null : navigator))
  }, [])

  // Prefetch the real build info at mount so the About dialog is accurate the
  // instant it opens (no fake literal, no flash of a stale version).
  useEffect(() => {
    let active = true
    void getCodevalancheDesktopBuildInfoFromGlobal().then((info) => {
      if (active && info && !("kind" in info)) setBuildInfo(info)
    })
    return () => {
      active = false
    }
  }, [])

  function handleTitleBarAction(action: CodevalancheStudioDesktopMenuAction) {
    if (action === "about") {
      setIsAboutOpen(true)
      return
    }
    // Handled here, like About: the Studio has nothing to do with closing its
    // own window, and routing it through `onAction` would only add a case to
    // the shell that forwards straight back to the desktop bridge.
    if (action === "exit") {
      requestCodevalancheStudioDesktopExit()
      return
    }
    // Answered here for the same reason: the Studio has nothing to decide about
    // the service it runs on, and when this row matters the Studio may not be
    // on screen at all — the window can be showing the shell's stopped-service
    // page, where `onAction` reaches nobody.
    if (action === "restart-sidecar") {
      requestCodevalancheStudioDesktopSidecarRestart({ askFirst: askBeforeRestartingARunningService })
      return
    }
    input.onAction(action)
  }

  // The service is running normally: say so, name any running tasks, and let
  // the person choose. Only "Restart now" sends the shell's ticket back.
  function askBeforeRestartingARunningService(confirmation: string) {
    void restartGate.confirm("service").then((verdict) => {
      if (verdict !== "confirmed") return
      // H104: recorded with the service first, so a task this restart stops
      // comes back interrupted, not failed; taken back unless the shell took it.
      return restartGate.restartWithIntent({
        verdict,
        kind: "service",
        refused: (answer) => !isCodevalancheSidecarRestartAccepted(answer),
        restart: () => new Promise<unknown>((onAnswer) => {
          requestCodevalancheStudioDesktopSidecarRestart({ confirmation, askFirst: askBeforeRestartingARunningService, onAnswer })
        }),
      })
    })
  }

  if (input.placement === "tabs") {
    return (
      <>
        <CodevalancheStudioDesktopAppMenu platform={keyboardPlatform} rows={keyboardRows} onAction={handleTitleBarAction}
          canToggleSidebar={!!input.onToggleSidebar} />
        {windowControlsModel ? <CodevalancheWindowControlsButtons model={windowControlsModel} /> : null}
        {/* The Windows caption buttons the OS paints over the top strip, as in the row's window-controls inset. */}
        {input.isNativeWindow && !windowControlsModel ? <div aria-hidden className="w-36 shrink-0" /> : null}
        {createPortal(
          <>
            <CodevalancheStudioAboutDialog open={isAboutOpen} buildInfo={buildInfo} onClose={() => setIsAboutOpen(false)} />
            {restartGate.dialog}
          </>,
          document.body,
        )}
      </>
    )
  }

  return (
    <>
      <header
        className={[
          "relative z-50 flex h-9 shrink-0 select-none items-center bg-[var(--codevalanche-studio-titlebar-bg)] pl-3 text-platform-caption text-[var(--codevalanche-studio-titlebar-muted)]",
          // The right gutter clears the Windows caption buttons the OS paints
          // over this strip. A browser tab has none, so reserving 9rem there
          // would just be dead space — and neither does the Tauri shell, which
          // runs `decorations: false` and draws its own controls INTO this row
          // (below). Reserving the gutter there too would leave 9rem of dead
          // space beside the buttons.
          input.isNativeWindow && !windowControlsModel ? "pr-[var(--cv-window-controls-inset,144px)]" : "pr-3",
        ].join(" ")}
        style={codevalancheStudioDesktopDragStyle}
      >
        {/* At high WebView zoom the navigation may overflow its flex allotment.
            Keep it out of the caption area; the gutter preserves focus rings
            and the shared menus render through their existing portals. */}
        <div className="-mx-1 flex min-w-0 flex-1 items-center gap-2 overflow-x-clip px-1">
          {/* Reserve the macOS traffic-light gutter ONLY where the OS actually
              draws one. On Windows the caption buttons live on the right (see
              the window-controls inset), so an unconditional left gutter pushed these controls out
              of alignment with the sidebar column beneath them. */}
          {input.isNativeWindow && keyboardPlatform === "mac" ? (
            <div aria-hidden className="mr-1 h-5 w-[4.5rem] shrink-0" />
          ) : null}
          {input.onToggleSidebar && <CodevalancheStudioDesktopTitleBarIconButton
            label={studioT(input.isConversationSidebarCollapsed ? "studio.controls.titleBar.showSidebar" : "studio.controls.titleBar.hideSidebar")}
            selected={!input.isConversationSidebarCollapsed}
            onClick={input.onToggleSidebar}
          >
            <PanelLeft className="size-[var(--cv-icon)]" />
          </CodevalancheStudioDesktopTitleBarIconButton>}
          <CodevalancheStudioDesktopTitleBarIconButton
            label={studioT("studio.controls.menu.back")}
            disabled={history.canGoBack === false}
            onClick={() => input.onAction("back")}
          >
            <ChevronLeft className="size-[var(--cv-icon)]" />
          </CodevalancheStudioDesktopTitleBarIconButton>
          <CodevalancheStudioDesktopTitleBarIconButton
            label={studioT("studio.controls.menu.forward")}
            disabled={history.canGoForward === false}
            onClick={() => input.onAction("forward")}
          >
            <ChevronRight className="size-[var(--cv-icon)]" />
          </CodevalancheStudioDesktopTitleBarIconButton>
          {/* File / Edit / View act on a real application window. In a browser
              tab there is none, so the menu bar is the one part of this strip
              that stays Electron-only. */}
          {input.isNativeWindow ? (
            <nav className="ml-3 flex min-w-0 items-center gap-1" aria-label={studioT("studio.controls.titleBar.menuRegion")}>
              {CODEVALANCHE_STUDIO_DESKTOP_MENU_GROUPS.map((group) => (
                <CodevalancheStudioDesktopMenuButton
                  key={group.label}
                  group={group}
                  platform={keyboardPlatform}
                  rows={keyboardRows}
                  onAction={handleTitleBarAction}
                />
              ))}
            </nav>
          ) : null}
        </div>
        {/* ONE ROW. The owner rejected window controls stacked above the
            File/Edit row outright, so on the shell that draws its own controls
            they belong here, at the right edge of the row that already exists.
            Renders only where the bridge offers them: a browser tab and the
            macOS shell (native traffic lights) both resolve to null. */}
        {windowControlsModel ? (
          <CodevalancheWindowControlsButtons model={windowControlsModel} />
        ) : null}
      </header>
      <CodevalancheStudioAboutDialog open={isAboutOpen} buildInfo={buildInfo} onClose={() => setIsAboutOpen(false)} />
      {restartGate.dialog}
    </>
  )
}

// The build stamp (channel · build label · commit) is deliberately never
// painted in this dialog — HANDOFF-EXE-DEEP-BUGHUNT-20260903 item 4. Support
// still needs it; it stays in the Diagnostics bundle
// (collectCodevalancheDiagnosticsClientFacts).
//
// Owner, 11 Oct 2026: a small centred card — the mark, the name, one version
// line, one quiet release date, the copyright and OK. Checking for updates is
// Help ▸ Check for Updates and Settings ▸ About, not this card.
function CodevalancheStudioAboutDialog(input: {
  open: boolean
  buildInfo: CodevalancheDesktopBuildInfo | null
  onClose: () => void
}) {
  if (!input.open) return null

  const version = input.buildInfo?.version || CODEVALANCHE_STUDIO_ABOUT_FALLBACK_VERSION
  const released = input.buildInfo
    ? formatCodevalancheDesktopReleaseDate(input.buildInfo.generatedAt)
    : CODEVALANCHE_STUDIO_ABOUT_FALLBACK_RELEASED

  return (
    <FullscreenLayer
      className="z-[80] flex items-center justify-center bg-black/35 px-4"
      data-codevalanche-window-cover=""
      role="presentation"
      onMouseDown={input.onClose}
    >
      <DialogSurface onClose={input.onClose}><section
        aria-label={studioT("studio.controls.menu.about")}
        className="w-[min(380px,calc(100vw-32px))] overflow-hidden rounded-[var(--cv-radius-surface)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-[var(--codevalanche-neutral-900)] shadow-[0_24px_80px_rgba(0,0,0,0.35)]"
        style={codevalancheStudioDesktopNoDragStyle}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex flex-col items-center px-8 pb-6 pt-8 text-center">
          <img src="/codevalanche-mark-light.svg" alt="" className="h-20 w-20 dark:hidden object-contain" />
          <img src="/codevalanche-mark.svg" alt="" className="hidden h-20 w-20 dark:block object-contain" />
          <h2 className="mt-4 text-platform-h2 font-semibold">Codevalanche</h2>
          <p data-about-version className="mt-2 text-platform-body text-[var(--codevalanche-neutral-600)]">
            {version ? studioT("studio.core.aboutVersion", { version }) : studioT("studio.core.aboutVersionUnavailable")}
          </p>
          {version && released ? (
            <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
              {studioT("studio.core.aboutReleased", { date: released })}
            </p>
          ) : null}
          <p className="mt-6 text-platform-caption text-[var(--cv-fg-muted)]">
            &copy; <a href="https://radovar.com" target="_blank" rel="noopener noreferrer"
              onClick={(event) => { event.preventDefault(); void openCodevalancheDesktopExternalWithBrowserFallback(resolveCodevalancheDesktopExternalHost(globalThis), "https://radovar.com", (url, target, features) => window.open(url, target, features)) }}
              className="underline underline-offset-4 focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--cv-border-strong)]">{CODEVALANCHE_STUDIO_ABOUT_COMPANY}</a>
          </p>
        </div>
        <div className="flex items-center justify-center px-6 pb-6">
          <Button variant="native" size="unstyled"
            type="button"
            onClick={input.onClose}
            className="h-[var(--cv-control-lg)] min-w-[9rem] rounded-[var(--cv-radius-control)] border border-[var(--cv-border)] px-6 text-platform-body font-medium transition-colors ui-hover-surface"
          >
            {studioT("studio.controls.titleBar.ok")}
          </Button>
        </div>
      </section></DialogSurface>
    </FullscreenLayer>
  )
}

function CodevalancheStudioDesktopTitleBarIconButton(input: {
  label: string
  selected?: boolean
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Button variant="native" size="unstyled"
      type="button"
      aria-label={input.label}
      aria-pressed={input.selected}
      disabled={input.disabled}
      title={input.label}
      onClick={input.onClick}
      className={[
        "grid size-[var(--cv-control-sm)] place-items-center rounded-[var(--cv-radius-control)] text-[var(--codevalanche-studio-titlebar-icon)] transition-colors",
        "disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent",
        input.selected
          ? "bg-[var(--codevalanche-studio-titlebar-control-active-bg)] text-[var(--codevalanche-studio-titlebar-control-active-fg)]"
          : "hover:bg-[var(--codevalanche-studio-titlebar-control-hover-bg)] hover:text-[var(--codevalanche-studio-titlebar-fg)]",
      ].join(" ")}
      style={codevalancheStudioDesktopNoDragStyle}
    >
      {input.children}
    </Button>
  )
}

const CODEVALANCHE_STUDIO_DESKTOP_MENU_SUBMENU_KEYS = {
  view: "studio.controls.menu.view",
  navigate: "studio.controls.menu.navigate",
  help: "studio.controls.menu.help",
} as const satisfies Record<string, CodevalancheStudioLocaleKey>

const CODEVALANCHE_STUDIO_DESKTOP_MENU_ITEMS = CODEVALANCHE_STUDIO_DESKTOP_MENU_GROUPS.flatMap((group) => group.items)

/** A row of the table, wherever the layout puts it. */
function CodevalancheStudioDesktopMenuActionRow(input: {
  action: CodevalancheStudioDesktopMenuAction
  platform: CodevalancheKeyboardPlatform
  rows: readonly CodevalancheKeyboardShortcutRow[]
  onAction: (action: CodevalancheStudioDesktopMenuAction) => void
  canToggleSidebar: boolean
}) {
  if (input.action === "toggle-sidebar" && !input.canToggleSidebar) return null
  const item = CODEVALANCHE_STUDIO_DESKTOP_MENU_ITEMS.find((candidate) => candidate.kind === "item" && candidate.action === input.action)
  if (item?.kind !== "item") return null
  return (
    <DropdownMenuItem onSelect={() => input.onAction(item.action)}>
      <span className="min-w-0 flex-1 truncate">{studioT(CODEVALANCHE_STUDIO_DESKTOP_MENU_ITEM_KEYS[item.action])}</span>
      {item.shortcutId || item.legend ? (
        <span className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">
          {item.shortcutId ? formatCodevalancheKeyboardShortcutById(item.shortcutId, input.platform, input.rows) : item.legend}
        </span>
      ) : null}
    </DropdownMenuItem>
  )
}

/** One menu for the whole row, laid out in `codevalancheStudioDesktopMenuLayout.ts`. */
function CodevalancheStudioDesktopAppMenu(input: {
  platform: CodevalancheKeyboardPlatform
  rows: readonly CodevalancheKeyboardShortcutRow[]
  onAction: (action: CodevalancheStudioDesktopMenuAction) => void
  canToggleSidebar: boolean
}) {
  const label = studioT("studio.projectTabs.menu")
  const tabs = useContext(CodevalancheStudioProjectTabMenuContext)
  const shared = { platform: input.platform, rows: input.rows, onAction: input.onAction, canToggleSidebar: input.canToggleSidebar }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="native" size="unstyled" type="button" className="cv-tabs-caption" data-testid="project-tab-app-menu" aria-label={label} title={label}>
          <ChevronDown aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent presentation="compact" align="end" sideOffset={2} className="w-[calc(var(--cv-u)*280)] max-w-[calc(100vw-32px)]" data-testid="project-tab-app-menu-content">
        {CODEVALANCHE_STUDIO_DESKTOP_MENU_LAYOUT.map((group, groupIndex) => [
          groupIndex ? <DropdownMenuSeparator key={`separator-${groupIndex}`} /> : null,
          ...group.map((row) => {
            if (row.kind === "action") return <CodevalancheStudioDesktopMenuActionRow key={row.action} action={row.action} {...shared} />
            if (row.kind === "tab") {
              const run = row.tab === "close" ? tabs?.closeTab : tabs?.reopenTab
              return (
                <DropdownMenuItem key={row.tab} disabled={!run} onSelect={() => run?.()}>
                  <span className="min-w-0 flex-1 truncate">{studioT(row.tab === "close" ? "studio.projectTabs.closeTab" : "studio.controls.menu.reopenClosedTab")}</span>
                  <span className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">{CODEVALANCHE_STUDIO_PROJECT_TAB_CHORDS[row.tab]}</span>
                </DropdownMenuItem>
              )
            }
            if (row.kind === "recentlyClosed") {
              const closed = tabs?.closed ?? []
              return closed.length === 0
                ? <DropdownMenuItem key="recently-closed" disabled>{studioT("studio.projectTabs.recentlyClosed")}</DropdownMenuItem>
                : (
                  <DropdownMenuSub key="recently-closed">
                    <DropdownMenuSubTrigger>{studioT("studio.projectTabs.recentlyClosed")}</DropdownMenuSubTrigger>
                    <DropdownMenuPortal>
                      <DropdownMenuSubContent className="w-[260px]">
                        {closed.map((tab) => <DropdownMenuItem key={tab.id} onSelect={() => tabs?.reopen(tab.id)}><span className="min-w-0 flex-1 truncate">{tab.name}</span></DropdownMenuItem>)}
                      </DropdownMenuSubContent>
                    </DropdownMenuPortal>
                  </DropdownMenuSub>
                )
            }
            return (
              <DropdownMenuSub key={row.submenu}>
                <DropdownMenuSubTrigger>{studioT(CODEVALANCHE_STUDIO_DESKTOP_MENU_SUBMENU_KEYS[row.submenu])}</DropdownMenuSubTrigger>
                <DropdownMenuPortal>
                  <DropdownMenuSubContent className="w-[280px]">
                    {CODEVALANCHE_STUDIO_DESKTOP_MENU_SUBMENUS[row.submenu].map((actions, index) => [
                      index ? <DropdownMenuSeparator key={`${row.submenu}-separator-${index}`} /> : null,
                      ...actions.map((action) => <CodevalancheStudioDesktopMenuActionRow key={action} action={action} {...shared} />),
                    ])}
                  </DropdownMenuSubContent>
                </DropdownMenuPortal>
              </DropdownMenuSub>
            )
          }),
        ])}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function CodevalancheStudioDesktopMenuButton(input: {
  group: (typeof CODEVALANCHE_STUDIO_DESKTOP_MENU_GROUPS)[number]
  platform: CodevalancheKeyboardPlatform
  rows: readonly CodevalancheKeyboardShortcutRow[]
  onAction: (action: CodevalancheStudioDesktopMenuAction) => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="native" size="unstyled"
          type="button"
          className="h-[var(--cv-control-sm)] rounded-[var(--cv-radius-control)] px-2 text-platform-caption font-medium text-[var(--codevalanche-studio-titlebar-muted)] transition-colors hover:bg-[var(--codevalanche-studio-titlebar-control-hover-bg)] hover:text-[var(--codevalanche-studio-titlebar-fg)] data-[state=open]:bg-[var(--codevalanche-studio-titlebar-control-hover-bg)] data-[state=open]:text-[var(--codevalanche-studio-titlebar-fg)]"
          style={codevalancheStudioDesktopNoDragStyle}
        >
          {formatCodevalancheStudioDesktopMenuGroupLabel(input.group.label)}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent presentation="compact" align="start" sideOffset={4} className="w-[calc(var(--cv-u)*220)] max-w-[calc(100vw-32px)]">
        <CodevalancheStudioDesktopMenuRows {...input} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function CodevalancheStudioDesktopMenuRows(input: {
  group: (typeof CODEVALANCHE_STUDIO_DESKTOP_MENU_GROUPS)[number]
  platform: CodevalancheKeyboardPlatform
  rows: readonly CodevalancheKeyboardShortcutRow[]
  onAction: (action: CodevalancheStudioDesktopMenuAction) => void
}) {
  return input.group.items.filter((item) => item.kind === "separator" || !CODEVALANCHE_STUDIO_DESKTOP_MENU_RETIRED_ACTIONS.has(item.action)).map((item, index) => (
    item.kind === "separator"
      ? <DropdownMenuSeparator key={`${input.group.label}-separator-${index}`} />
      : (
        <DropdownMenuItem
          key={item.label}
          onSelect={() => input.onAction(item.action)}
        >
          <span className="min-w-0 flex-1 truncate">{studioT(CODEVALANCHE_STUDIO_DESKTOP_MENU_ITEM_KEYS[item.action])}</span>
          {item.shortcutId || item.legend ? (
            <span className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">
              {item.shortcutId
                ? formatCodevalancheKeyboardShortcutById(item.shortcutId, input.platform, input.rows)
                : item.legend}
            </span>
          ) : null}
        </DropdownMenuItem>
      )
  ))
}
