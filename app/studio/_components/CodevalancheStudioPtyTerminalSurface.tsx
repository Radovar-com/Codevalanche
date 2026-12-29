"use client"

import { MessageSquarePlus, X } from "@/components/ui/icons"
import { Banner } from "@/components/ui/banner"
import { ErrorState } from "@/components/ui/screen-states"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { CodevalancheStudioTerminalDisplayMenu, CodevalancheStudioTerminalEmptyState, CodevalancheStudioTerminalPaneHeader, CodevalancheStudioTerminalShellNotice, terminalSessionDomSuffix } from "./CodevalancheStudioTerminalDisplayMenu"

import {
  useCodevalancheStudioLocalization,
  type CodevalancheStudioLocaleKey,
} from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheMessageValues } from "@/lib/localization/codevalancheLocaleMessages.ts"
import { formatCodevalancheBytes } from "@/lib/localization/codevalancheDisplayFormat.ts"
/**
 * Codevalanche Studio - interactive terminal surface.
 *
 * The Terminal pane (owner, 12 and 14 Oct 2026, as in Claude's desktop app):
 * one header row ("Terminal" with one shell, the shells as tabs from the
 * second), "+", ⋮ and the pane's own controls, and xterm for the active
 * session on a canvas of its own. The shells are the conversation's on
 * screen (`codevalancheStudioTerminalShellOwners.ts`). Every
 * routing and authority decision comes from `useCodevalancheStudioPtySessions`. Contains no
 * Node import, no native import and no main-process module, so the browser
 * shell stays clean (pinned by codevalanche-desktop-pty-client-boundary).
 */

import { FitAddon } from "@xterm/addon-fit"
import { Terminal } from "@xterm/xterm"
import "@xterm/xterm/css/xterm.css"
import { attachCodevalancheTerminalWheel, CODEVALANCHE_TERMINAL_WHEEL_SENSITIVITY } from "@/lib/ui/codevalanche-terminal-wheel"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"

import {
  buildCodevalancheDesktopPtyChatSelection,
  type CodevalancheDesktopPtyChatSelection,
} from "@/lib/desktop/chat/codevalancheDesktopPtyChatSelection"
import type { CodevalancheDesktopPtySession } from "@/lib/desktop/codevalancheDesktopPtyTypes"
import { useCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime.ts"
import { resolveCodevalancheTerminalAppearance } from "@/lib/ui/codevalanche-terminal-appearance.ts"
import { waitForCodevalancheTerminalFontReady } from "@/lib/ui/codevalanche-terminal-font-settle.ts"

import { areCodevalancheStudioPtyWorkspaceRootsEqual, useCodevalancheStudioPtySessions } from "./useCodevalancheStudioPtySessions"
import { describeCodevalancheStudioPtyOutputNotice } from "./codevalancheStudioPtyNotices"
import { resolveCodevalancheStudioPtyKeyAction, TERMINAL_INPUT_SESSION_ATTRIBUTE, TERMINAL_STARTUP_INPUT_EVENT } from "./codevalancheStudioPtyInterruptKeymap"
import {
  applyCodevalancheStudioTerminalDisplay,
  CODEVALANCHE_STUDIO_TERMINAL_COPY_ON_SELECT_DELAY_MS,
  copyCodevalancheStudioTerminalSelection,
  estimateCodevalancheStudioTerminalGeometry,
} from "./codevalancheStudioTerminalDisplay"
import type { CodevalancheStudioTerminalConversation } from "./codevalancheStudioTerminalShellOwners"
import { useCodevalancheDesktopTerminalPreferences } from "./useCodevalancheDesktopTerminalPreferences"
import { CodevalancheStudioTerminalFindBar } from "./CodevalancheStudioTerminalFindBar"
import { CODEVALANCHE_KEYBOARD_CONTEXT_ATTRIBUTE } from "@/lib/ui/keyboard-keymap.ts"

type StudioTranslate = (key: CodevalancheStudioLocaleKey, values?: CodevalancheMessageValues) => string

function statusLabel(session: CodevalancheDesktopPtySession, t: StudioTranslate): string {
  if (session.status === "starting") return t("studio.remaining.starting")
  if (session.status === "running") return t("studio.remaining.scripts.running")
  if (session.status === "blocked") return t("studio.terminal.status.blocked")
  if (session.status === "closed") return t("studio.terminal.status.closed")
  const ended = t("studio.terminal.status.ended")
  return session.status === "exited" && typeof session.exitCode === "number" && Number.isSafeInteger(session.exitCode)
    ? `${ended} · ${t("studio.steps.exitCode", { code: String(session.exitCode) })}`
    : ended
}

/**
 * Each tab's name: the shell's own title, numbered from the second shell with
 * that title ("PowerShell", "PowerShell 2"). Never the session id, who started
 * it or its status (owner, 12 Oct 2026: "nu știu ce fac toate acele meniuri").
 */
function labelTerminalSessions(
  sessions: readonly CodevalancheDesktopPtySession[],
  t: StudioTranslate,
): ReadonlyMap<string, string> {
  const seen = new Map<string, number>()
  const labels = new Map<string, string>()
  for (const session of sessions) {
    const title = session.title.trim() || t("studio.activity.terminal")
    const index = (seen.get(title) ?? 0) + 1
    seen.set(title, index)
    labels.set(session.sessionId, index === 1 ? title : t("studio.terminal.sessionOrdinal", { shell: title, index }))
  }
  return labels
}

/**
 * Whether the host has anything to replay for a session.
 *
 * A session that has not started yet has no output and no host record: asking
 * would be answered "unknown session" and printed as "this terminal session is
 * no longer running" at the top of a terminal that is about to start (Q82).
 */
function isReplayableTerminalStatus(status: CodevalancheDesktopPtySession["status"] | null | undefined): boolean {
  return status === "running" || status === "exited" || status === "closed"
}


export type CodevalancheStudioPtyTerminalSurfaceProps = {
  /**
   * Workspace the shell would start in. `null` is a real answer, not a
   * placeholder: with no workspace selected the controller refuses to open a
   * session and says so, instead of starting a shell somewhere unnamed.
   */
  workspaceRoot: string | null
  /**
   * Start one session on first display after host adoption, in the
   * "Integrated terminal shell" the person chose (R2-6: this used to be a
   * hard-coded PowerShell).
   */
  autoOpen?: boolean
  /** Present when a chat composer can receive selected PTY text (⋮ "Add to chat"). */
  onAddSelectionToChat?: (prompt: string) => void
  /**
   * The Terminal pane: takes Settings' CLI sign-in requests (lot C, C3).
   * Such a request opens its own session, which replaces `autoOpen`'s.
   */
  acceptsCliSignIn?: boolean
  /** The pane's own controls (maximize, ×), at the end of the terminal's header. */
  headerControls?: ReactNode
  /**
   * The conversation on screen: the terminal shows its shells and no other's,
   * and a shell opened here is its own (owner, 14 Oct 2026). Omitted: every
   * shell of the window.
   */
  conversation?: CodevalancheStudioTerminalConversation | null
}

// Shared only while a native plan/start is pending. A completed or denied
// launch must not prevent a later deliberate reopening of the terminal.
const inFlightAutoOpens = new Map<string, Promise<unknown>>()

export function CodevalancheStudioPtyTerminalSurface(input: CodevalancheStudioPtyTerminalSurfaceProps) {
  const { t: studioT, translator: studioTranslator } = useCodevalancheStudioLocalization()
  // The "Integrated terminal shell" preference, already reconciled against the
  // shells this PC really has. It reaches `openSession` and nothing else, so it
  // can only ever affect the NEXT session.
  const terminalPreferences = useCodevalancheDesktopTerminalPreferences()
  const controller = useCodevalancheStudioPtySessions({
    workspaceRoot: input.workspaceRoot,
    preferredShell: terminalPreferences.shell.shell,
    acceptsCliSignIn: input.acceptsCliSignIn,
    conversation: input.conversation,
  })
  const { state: appearanceState, variant: appearanceVariant } = useCodevalancheAppearance()
  // The ⋮ menu's choices (cursor, blinking, scrollback) ride on the
  // appearance: one set of options, applied in place like a theme edit.
  const { cursorStyle, cursorBlink, copyOnSelect, scrollbackLines } = terminalPreferences.display
  const terminalAppearance = useMemo(
    () => applyCodevalancheStudioTerminalDisplay(
      resolveCodevalancheTerminalAppearance(appearanceState, appearanceVariant),
      { cursorStyle, cursorBlink, copyOnSelect, scrollbackLines },
    ),
    [appearanceState, appearanceVariant, cursorStyle, cursorBlink, copyOnSelect, scrollbackLines],
  )
  const copyOnSelectRef = useRef(copyOnSelect)
  copyOnSelectRef.current = copyOnSelect
  const {
    activeSessionId, acceptsInput, registerWriter, beginSessionAttachment,
    sendInput, sendResize, reattachSession, interrupt,
  } = controller

  const hostRef = useRef<HTMLDivElement | null>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  /** Ctrl+F: the find row is open for this terminal; the number re-selects its query on a second press. */
  const [findRequest, setFindRequest] = useState<{ terminal: Terminal; sessionId: string; initialQuery: string; focus: number } | null>(null)
  // Recall only the last query per open tab, in this pane and conversation.
  const findQueries = useRef(new Map<string, string>())
  useLayoutEffect(() => {
    findQueries.current.clear()
    setFindRequest(null)
  }, [input.workspaceRoot, input.conversation?.workspaceId, controller.conversationKey])
  useLayoutEffect(() => {
    for (const id of findQueries.current.keys()) {
      if (!controller.sessions.some(tab => tab.sessionId === id && tab.status !== "closed")) findQueries.current.delete(id)
    }
  }, [controller.sessions])
  const terminalAppearanceRef = useRef(terminalAppearance)
  const activeSessionRef = useRef(controller.activeSession)
  activeSessionRef.current = controller.activeSession
  const [chatSelection, setChatSelection] = useState<CodevalancheDesktopPtyChatSelection | null>(null)
  /**
   * The session the single live xterm is currently showing. There is exactly
   * one Terminal at a time: switching tabs disposes it and mounts a fresh,
   * empty one for the new session. That emptiness is load-bearing - it is why
   * `beginSessionAttachment` may reset the replay cursor to zero, and why the
   * replay then repaints the whole session without duplicating anything.
   */
  const attachedSessionRef = useRef<string | null>(null)
  /** The attached session whose output was already asked for (see `isReplayableTerminalStatus`). */
  const replayedSessionRef = useRef<string | null>(null)
  const activeStatus = controller.activeSession?.status ?? null
  const autoOpenAttemptRef = useRef<string | null>(null)
  const autoOpenGenerationRef = useRef(0)
  /**
   * The size a new shell starts at: the open terminal's own, or, before one
   * exists, the area it is about to fill (an 80-column start in a narrow pane
   * wraps the shell's first lines for a screen it is not shown on).
   */
  const measureViewport = useCallback(() => {
    const terminal = terminalRef.current
    if (terminal && terminal.cols > 0 && terminal.rows > 0) return { cols: terminal.cols, rows: terminal.rows }
    const host = hostRef.current
    return estimateCodevalancheStudioTerminalGeometry({
      width: host?.clientWidth ?? 0,
      height: host?.clientHeight ?? 0,
      fontSize: terminalAppearanceRef.current.fontSize,
    })
  }, [])
  const autoOpenContextRef = useRef({
    sessions: controller.sessions,
    openSession: controller.openSession,
    reportOpenError: controller.reportOpenError,
    cliSignInHandled: controller.cliSignInHandled,
    conversationKey: controller.conversationKey,
    viewport: measureViewport,
  })
  autoOpenContextRef.current = {
    sessions: controller.sessions,
    openSession: controller.openSession,
    reportOpenError: controller.reportOpenError,
    cliSignInHandled: controller.cliSignInHandled,
    conversationKey: controller.conversationKey,
    viewport: measureViewport,
  }

  useEffect(() => {
    const workspaceRoot = input.workspaceRoot?.trim()
    // Two projects may share a folder while their live shells remain separate.
    const folder = workspaceRoot?.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase()
    const key = folder ? JSON.stringify([input.conversation?.workspaceId, folder]) : null
    // Wait for the saved shell preference before opening by itself; the
    // defaults of the first render are not the person's choice.
    if (!terminalPreferences.ready) return
    if (!input.autoOpen || !key) {
      if (autoOpenAttemptRef.current !== null) {
        autoOpenAttemptRef.current = null
        autoOpenGenerationRef.current += 1
      }
      return
    }
    if (autoOpenAttemptRef.current !== null && autoOpenAttemptRef.current !== key) {
      autoOpenAttemptRef.current = null
      autoOpenGenerationRef.current += 1
    }
    const adoption = controller.initialAdoption
    if (adoption.status === "pending" || !areCodevalancheStudioPtyWorkspaceRootsEqual(adoption.workspaceRoot, workspaceRoot)) return
    // A CLI sign-in (lot C, C3) opened this panel with a session of its own;
    // that session is this panel's automatic one.
    if (controller.cliSignInHandled) {
      autoOpenAttemptRef.current = key
      return
    }
    if (autoOpenAttemptRef.current === key) return
    autoOpenAttemptRef.current = key
    const generation = ++autoOpenGenerationRef.current
    void (async () => {
      // Read the host again for each explicit open. The initial adoption may
      // have seen a shell that has since exited while this panel was hidden.
      const directory = await controller.adoptHostSessions().catch(() => null)
      // An unavailable list is not evidence of zero sessions. Only a fresh,
      // positive host verdict may authorize automatic creation of a shell.
      if (generation !== autoOpenGenerationRef.current || !directory || directory.unavailable) return
      if (directory.live.some((session) => !session.workspaceRoot || areCodevalancheStudioPtyWorkspaceRootsEqual(
        session.workspaceRoot,
        workspaceRoot,
      ))) return
      const current = autoOpenContextRef.current
      if (current.cliSignInHandled) return
      if (current.sessions.some((session) =>
        areCodevalancheStudioPtyWorkspaceRootsEqual(session.workspaceRoot, workspaceRoot)
        && ["planned", "starting"].includes(session.status)
      )) return
      // One launch at a time per project and conversation.
      const launchKey = `${key}\u0000${current.conversationKey ?? ""}`
      if (inFlightAutoOpens.has(launchKey)) return
      // No explicit shell: `openSession` applies the "Integrated terminal
      // shell" preference, exactly as the new-terminal button does.
      const { cols, rows } = current.viewport()
      const launch = current.openSession(undefined, { cols, rows })
      inFlightAutoOpens.set(launchKey, launch)
      try {
        await launch
      } catch {
        current.reportOpenError()
      } finally {
        if (inFlightAutoOpens.get(launchKey) === launch) inFlightAutoOpens.delete(launchKey)
      }
    })()
  }, [input.autoOpen, input.workspaceRoot, input.conversation?.workspaceId, controller.initialAdoption, controller.adoptHostSessions, controller.cliSignInHandled, terminalPreferences.ready])

  useEffect(() => () => {
    // React StrictMode replays mount effects; invalidate the first async host
    // read and allow the replay to decide. A real unmount also cancels a late
    // read, while an already-started host launch stays in the shared map.
    autoOpenGenerationRef.current += 1
    autoOpenAttemptRef.current = null
  }, [])

  // --- mount a terminal for the active session -----------------------------
  useEffect(() => {
    const host = hostRef.current
    if (!host || !activeSessionId) return undefined
    if (attachedSessionRef.current === activeSessionId) return undefined

    host.replaceChildren()
    const terminal = new Terminal({
      convertEol: false,
      ...terminalAppearanceRef.current,
      cursorStyle: terminalAppearanceRef.current.cursorStyle,
      cursorInactiveStyle: terminalAppearanceRef.current.cursorInactiveStyle,
      cursorWidth: terminalAppearanceRef.current.cursorWidth,
      // The ⋮ menu's choices (10,000 lines unless the person picked another).
      cursorBlink: terminalAppearanceRef.current.cursorBlink,
      scrollback: terminalAppearanceRef.current.scrollback,
      scrollSensitivity: CODEVALANCHE_TERMINAL_WHEEL_SENSITIVITY,
      allowProposedApi: false,
    })
    attachCodevalancheTerminalWheel(terminal)
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host)
    try { fit.fit() } catch { /* host not laid out yet */ }

    terminalRef.current = terminal
    fitRef.current = fit
    attachedSessionRef.current = activeSessionId

    // Order matters: declare the empty screen first, then attach the writer,
    // then ask the host to fill it. Writing anything before the declaration
    // would be written twice - once now and once in the replay.
    beginSessionAttachment(activeSessionId)
    registerWriter(activeSessionId, (chunk) => new Promise<void>((resolve) => terminal.write(chunk, resolve)))
    // A shell still starting has nothing to replay yet; the effect below asks
    // once it runs (Q82).
    replayedSessionRef.current = null
    const attaching = activeSessionRef.current
    if (attaching?.sessionId === activeSessionId && isReplayableTerminalStatus(attaching.status)) {
      replayedSessionRef.current = activeSessionId
      void reattachSession(activeSessionId)
    }

    // Ctrl+C: interrupt with no selection, copy with one. See
    // `codevalancheStudioPtyInterruptKeymap` for why the mapping is resolved
    // outside this effect and why it must not become a plain 0x03 write.
    terminal.attachCustomKeyEventHandler((event) => {
      const action = resolveCodevalancheStudioPtyKeyAction(event, {
        hasSelection: terminal.hasSelection(),
      })
      if (action === "passthrough") return true
      if (action === "find") {
        // Returning false skips xterm handling, but the DOM event still reaches the desktop menu.
        event.preventDefault()
        const initialQuery = findQueries.current.get(activeSessionId) ?? ""
        setFindRequest(current => ({ terminal, sessionId: activeSessionId, initialQuery, focus: (current?.focus ?? 0) + 1 }))
        return false
      }
      if (action === "copy-selection") {
        // Linux's web view refuses the copy command here: xterm's selection is
        // not one of the page's own.
        event.preventDefault()
        void copyCodevalancheStudioTerminalSelection(terminal.getSelection())
        return false
      }
      if (action === "copy") {
        // Stop xterm before it turns Ctrl+C into ETX and clears the selection.
        // Do not preventDefault: the browser's native copy route still needs it.
        return false
      }
      interrupt()
      // Consumed: xterm must not also send its own 0x03, which would arrive as
      // an untyped write and, worse, as a second interrupt the authority could
      // read as a request to escalate.
      return false
    })

    const inputDisposable = terminal.onData((data) => sendInput(data, activeSessionId))
    const input = terminal.textarea
    const sendStartupInput = (event: Event) => {
      if (event instanceof CustomEvent && event.detail?.sessionId === activeSessionId && typeof event.detail.data === "string") {
        terminal.input(event.detail.data, true)
      }
    }
    input?.addEventListener(TERMINAL_STARTUP_INPUT_EVENT, sendStartupInput)
    input?.setAttribute(TERMINAL_INPUT_SESSION_ATTRIBUTE, activeSessionId)
    // Copy on select (⋮): a selection that has held still for a moment is
    // copied, so a drag copies once, at its end.
    let copyTimer: ReturnType<typeof setTimeout> | null = null
    const selectionDisposable = terminal.onSelectionChange(() => {
      if (copyTimer !== null) clearTimeout(copyTimer)
      input?.removeEventListener(TERMINAL_STARTUP_INPUT_EVENT, sendStartupInput)
      copyTimer = null
      const session = activeSessionRef.current
      if (!session || session.sessionId !== activeSessionId || !terminal.hasSelection()) {
        setChatSelection(null)
        return
      }
      if (copyOnSelectRef.current) {
        copyTimer = setTimeout(() => {
          copyTimer = null
          if (terminalRef.current !== terminal || !copyOnSelectRef.current || !terminal.hasSelection()) return
          void copyCodevalancheStudioTerminalSelection(terminal.getSelection())
        }, CODEVALANCHE_STUDIO_TERMINAL_COPY_ON_SELECT_DELAY_MS)
      }
      const position = terminal.getSelectionPosition()
      setChatSelection(buildCodevalancheDesktopPtyChatSelection({
        sessionId: session.sessionId,
        title: session.title,
        selectedText: terminal.getSelection(),
        lineStart: position ? position.start.y + 1 : undefined,
        lineEnd: position ? position.end.y + 1 : undefined,
      }))
    })
    // Report the real geometry once, so the PTY starts at the visible size.
    if (terminal.cols > 0 && terminal.rows > 0) sendResize(terminal.cols, terminal.rows)

    return () => {
      if (copyTimer !== null) clearTimeout(copyTimer)
      inputDisposable.dispose()
      selectionDisposable.dispose()
      registerWriter(activeSessionId, null)
      terminal.dispose()
      setFindRequest(null)
      terminalRef.current = null
      fitRef.current = null
      attachedSessionRef.current = null
      replayedSessionRef.current = null
    }
  }, [activeSessionId, registerWriter, beginSessionAttachment, reattachSession, sendInput, sendResize, interrupt])

  useEffect(() => {
    const input = terminalRef.current?.textarea
    if (!input || !acceptsInput) return
    input.setAttribute("data-codevalanche-pane-focus", "terminal-input")
    return () => input.removeAttribute("data-codevalanche-pane-focus")
  }, [activeSessionId, acceptsInput])

  // The shell this terminal was mounted for has started (or ended): now there
  // is something to replay, and the PTY learns the size it is actually shown
  // at. Before, a session still starting got neither — the replay printed
  // "no longer running" and the shell kept the 80×24 it was planned with.
  useEffect(() => {
    if (!activeSessionId || attachedSessionRef.current !== activeSessionId) return
    if (replayedSessionRef.current === activeSessionId || !isReplayableTerminalStatus(activeStatus)) return
    replayedSessionRef.current = activeSessionId
    void reattachSession(activeSessionId)
    const terminal = terminalRef.current
    if (activeStatus !== "running" || !terminal) return
    try { fitRef.current?.fit() } catch { /* host not laid out yet */ }
    if (terminal.cols > 0 && terminal.rows > 0) sendResize(terminal.cols, terminal.rows)
  }, [activeSessionId, activeStatus, reattachSession, sendResize])

  // Required runtime behavior: a theme edit repaints the already open
  // xterm canvas. Do not remount here -- recreating a terminal loses scrollback
  // and risks replaying a live session; xterm supports mutable options instead.
  useEffect(() => {
    terminalAppearanceRef.current = terminalAppearance
    const terminal = terminalRef.current
    if (!terminal) return
    let cancelled = false
    const refreshAppearance = () => {
      if (cancelled || terminalRef.current !== terminal) return
      terminal.options = terminalAppearance
      const fit = fitRef.current
      if (fit) {
        try { fit.fit() } catch { /* host can be hidden during a settings update */ }
      }
      if (terminal.rows > 0) terminal.refresh(0, terminal.rows - 1)
      if (terminal.cols > 0 && terminal.rows > 0) sendResize(terminal.cols, terminal.rows)
    }
    refreshAppearance()

    // `Terminal.options` swaps the font synchronously, but a web font can
    // settle later. Refit and repaint once it has actually loaded so xterm does
    // not retain fallback glyph measurements or a stale canvas atlas.
    void waitForCodevalancheTerminalFontReady({
      fontFamily: terminalAppearance.fontFamily,
      fontSize: terminalAppearance.fontSize,
    }).then(refreshAppearance)
    return () => { cancelled = true }
  }, [terminalAppearance, sendResize])

  // --- keep the PTY viewport in step with the DOM --------------------------
  useEffect(() => {
    const host = hostRef.current
    if (!host || typeof ResizeObserver === "undefined") return undefined
    const observer = new ResizeObserver(() => {
      const fit = fitRef.current
      const terminal = terminalRef.current
      if (!fit || !terminal) return
      try { fit.fit() } catch { return }
      if (terminal.cols > 0 && terminal.rows > 0) sendResize(terminal.cols, terminal.rows)
    })
    observer.observe(host)
    return () => observer.disconnect()
  }, [sendResize])

  /**
   * Opens a session, carrying the viewport the user is actually looking at.
   *
   * There is no Approve button beside this any more. The host raises its own
   * native modal and spends a plan-bound receipt; a Start button here would
   * ask the same question first and decide nothing with the answer.
   */
  const handleOpenSession = useCallback(() => {
    void controller.openSession(undefined, measureViewport())
  }, [controller, measureViewport])

  const newSession = terminalPreferences.ready ? handleOpenSession : undefined
  const sessionLabels = useMemo(() => labelTerminalSessions(controller.sessions, studioT), [controller.sessions, studioT])
  const activeLabel = activeSessionId ? sessionLabels.get(activeSessionId) ?? null : null
  // The status line beside the terminal: the hook states what happened, and the sentence and the size
  // (number format, unit) are the reader's own.
  const outputNotice = controller.outputNotice
    ? describeCodevalancheStudioPtyOutputNotice(
      controller.outputNotice,
      (bytes) => formatCodevalancheBytes(bytes, { locale: studioTranslator.formattingLocale }),
    )
    : null
  const canAddSelection = Boolean(chatSelection && chatSelection.sessionId === activeSessionId)
  /** One shell needs no tab strip: the header says "Terminal" (owner, 14 Oct 2026, evening). */
  const hasSessionTabs = controller.sessions.length > 1
  const sessionTabPanel = hasSessionTabs && activeSessionId ? terminalSessionDomSuffix(activeSessionId) : null
  const { updateDisplay } = terminalPreferences
  // A shell that ended keeps what it printed, so its state gets a row of its
  // own under the output; over a shell still starting there is nothing to cover.
  const hasOutput = isReplayableTerminalStatus(activeStatus)
  const notReady = activeSessionId && !acceptsInput ? (
    <p
      role="status"
      aria-live="polite"
      className={`text-center text-platform-caption text-[var(--cv-fg-muted)] ${hasOutput ? "shrink-0 pt-1" : "pointer-events-none absolute inset-x-0 top-2"}`}
      data-testid="codevalanche-studio-pty-not-ready"
    >
      {controller.activeSession ? statusLabel(controller.activeSession, studioT) : studioT("studio.remaining.starting")}
    </p>
  ) : null

  return (
    <div dir="ltr" className="flex h-full min-h-0 flex-col text-start [unicode-bidi:isolate]" data-testid="codevalanche-studio-pty-surface"
      data-codevalanche-terminal-start-error={controller.error ? "" : undefined}>
      {/* The terminal's one header row (owner, 12 Oct 2026, as in Claude's
          desktop app): "Terminal" and "+" while there is one shell (or
          none); from the second shell the shells are tabs in this row (14
          Oct 2026). ⋮ and the pane's own maximize and × at the end. */}
      <CodevalancheStudioTerminalPaneHeader
        sessions={controller.sessions.map(session => ({
          sessionId: session.sessionId, cwd: session.cwd, label: sessionLabels.get(session.sessionId) ?? session.title,
        }))}
        activeSessionId={activeSessionId} onOpen={newSession} onSelect={controller.activateTab}
        onClose={id => { void controller.closeTab(id) }}
        controls={<>
          <CodevalancheStudioTerminalDisplayMenu display={terminalPreferences.display} updateDisplay={updateDisplay}>
              {input.onAddSelectionToChat && canAddSelection ? (
                <DropdownMenuItem
                  data-testid="codevalanche-studio-pty-add-to-chat"
                  title={chatSelection
                    ? studioT("studio.terminal.addSelectionToChat", { session: chatSelection.sessionLabel })
                    : studioT("studio.remaining.selectTerminalTextToAddItToChat")}
                  onSelect={() => {
                    if (!chatSelection || chatSelection.sessionId !== activeSessionId) return
                    input.onAddSelectionToChat?.(chatSelection.prompt)
                    terminalRef.current?.clearSelection()
                    setChatSelection(null)
                  }}
                >
                  <MessageSquarePlus className="size-[var(--cv-icon)]" />
                  {studioT("studio.remaining.addToChat")}
                </DropdownMenuItem>
              ) : null}
              {activeSessionId && activeLabel ? (
                <DropdownMenuItem onSelect={() => { void controller.closeTab(activeSessionId) }}>
                  <X className="size-[var(--cv-icon)]" />
                  {studioT("studio.terminal.closeSession", { session: activeLabel })}
                </DropdownMenuItem>
              ) : null}
              {input.onAddSelectionToChat || (activeSessionId && activeLabel) ? <DropdownMenuSeparator /> : null}
          </CodevalancheStudioTerminalDisplayMenu>
          {input.headerControls}
        </>} />

      {terminalPreferences.ready && !terminalPreferences.shellsReadFailure ? (
        <CodevalancheStudioTerminalShellNotice resolution={terminalPreferences.shell} onRetry={terminalPreferences.retryShells} />
      ) : null}

      {/* Host diagnostics remain internal; the visible failure is translated. */}
      {controller.error ? (
        <Banner tone="danger" dir="auto" className="m-4 shrink-0" data-testid="codevalanche-studio-pty-error">
          {studioT(controller.error.key, controller.error.values)}
        </Banner>
      ) : null}

      {outputNotice ? (
        <Banner tone="info" role="status" aria-live="polite" dir="auto"
          data-testid="codevalanche-studio-pty-output-notice">{studioT(outputNotice.key, outputNotice.values)}</Banner>
      ) : null}
      {/* The installed shells did not come back (28 Nov 2026): the terminal
          still opens on Auto, and the same Retry the git panels offer. */}
      {terminalPreferences.shellsReadFailure ? (
        <ErrorState
          presentation="panel"
          className="shrink-0"
          testId="codevalanche-studio-pty-shells-read-failed"
          message={studioT(terminalPreferences.shellsReadFailure === "timeout" ? "studio.failure.appBusy" : "studio.failure.retryHint")}
          retryLabel={studioT("studio.core.retry")}
          onRetry={terminalPreferences.retryShells}
        />
      ) : null}
      {terminalPreferences.displaySaveFailed ? (
        <Banner tone="info"
          role="status"
          aria-live="polite"
          data-testid="codevalanche-studio-pty-display-save-failed"
        >
          {studioT("studio.terminal.menu.saveFailed")}
        </Banner>
      ) : null}

      <div
        className="relative min-h-0 flex-1 bg-[var(--cv-bg)]"
        role={sessionTabPanel ? "tabpanel" : undefined}
        id={sessionTabPanel ? `codevalanche-pty-panel-${sessionTabPanel}` : undefined}
        aria-labelledby={sessionTabPanel ? `codevalanche-pty-tab-${sessionTabPanel}` : undefined}
      >
        {/* The terminal's own canvas (owner, 14 Oct 2026: as in Claude, a
            shade apart from the app, and the shell not glued to the corner):
            the padding is painted with xterm's own background, so the shell
            sits in one even block. xterm measures the inner box. */}
        <div
          className="absolute inset-0 box-border flex flex-col pt-2 pb-1 ps-3 pe-1"
          style={{ backgroundColor: terminalAppearance.theme.background }}
          data-testid="codevalanche-studio-pty-canvas"
        >
          <div
            ref={hostRef}
            role="region"
            aria-label={activeLabel
              ? studioT("studio.terminal.viewportLabel", { session: activeLabel })
              : studioT("studio.remaining.terminalSessions")}
            className="min-h-0 w-full flex-1"
            data-testid="codevalanche-studio-pty-viewport"
            // Marks the terminal for keymap conditions, so `!terminalFocus` on a
            // rebound shortcut is a claim Codevalanche can actually check.
            {...{ [CODEVALANCHE_KEYBOARD_CONTEXT_ATTRIBUTE]: "terminal" }}
          />
          {hasOutput ? notReady : null}
        </div>
        {findRequest && activeSessionId && findRequest.sessionId === activeSessionId ? (
          <CodevalancheStudioTerminalFindBar terminal={findRequest.terminal} focusRequest={findRequest.focus}
            initialQuery={findRequest.initialQuery} onClose={() => setFindRequest(null)}
            onQueryChange={query => {
              if (query && activeStatus !== "closed") findQueries.current.set(activeSessionId, query)
              else findQueries.current.delete(activeSessionId)
            }} />
        ) : null}
        {hasOutput ? null : notReady}
        {!activeSessionId ? (
          <CodevalancheStudioTerminalEmptyState onNewSession={newSession} />
        ) : null}
      </div>
    </div>
  )
}
