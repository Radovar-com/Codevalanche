"use client"

import { Banner } from "@/components/ui/banner"
import { CODEVALANCHE_DESKTOP_SHELL_LABELS, type CodevalancheDesktopIntegratedShellResolution } from "@/lib/desktop/codevalancheDesktopTerminalShellCatalog"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { Button } from "@/components/ui/button"
import { EllipsisVertical as MoreVertical, Plus, X, Terminal, History } from "@/components/ui/icons"
import { EmptyState } from "@/components/ui/screen-states"
import type { ReactNode } from "react"
import { Tabs } from "@/components/ui/tabs"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

import {
  CODEVALANCHE_DESKTOP_TERMINAL_CURSOR_STYLES,
  CODEVALANCHE_DESKTOP_TERMINAL_SCROLLBACK_LINES,
  type CodevalancheDesktopTerminalCursorStyle,
  type CodevalancheDesktopTerminalDisplaySettings,
  type CodevalancheDesktopTerminalScrollbackLines,
} from "@/lib/desktop/settings/index.ts"
import { formatCodevalancheStudioNumber, useCodevalancheStudioLocalization, type CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { CodevalancheStudioPaneHeader, CodevalancheStudioPaneTitle } from "./CodevalancheStudioPaneChrome"

const CURSOR_STYLE_LABEL_KEYS: Record<CodevalancheDesktopTerminalCursorStyle, CodevalancheStudioLocaleKey> = {
  block: "studio.terminal.menu.cursorBlock",
  bar: "studio.terminal.menu.cursorBar",
  underline: "studio.terminal.menu.cursorUnderline",
}

function isTerminalCursorStyle(value: string): value is CodevalancheDesktopTerminalCursorStyle {
  return (CODEVALANCHE_DESKTOP_TERMINAL_CURSOR_STYLES as readonly string[]).includes(value)
}

function readTerminalScrollbackLines(value: string): CodevalancheDesktopTerminalScrollbackLines | null {
  return CODEVALANCHE_DESKTOP_TERMINAL_SCROLLBACK_LINES.find((lines) => String(lines) === value) ?? null
}

type TerminalHeaderSession = { sessionId: string; cwd: string; label: string }

export function terminalSessionDomSuffix(sessionId: string): string {
  return encodeURIComponent(sessionId).replaceAll("%", "-")
}

export function CodevalancheStudioTerminalPaneHeader(input: {
  sessions: readonly TerminalHeaderSession[]
  activeSessionId: string | null
  onOpen?: () => void
  onSelect: (id: string) => void
  onClose: (id: string) => void
  controls: ReactNode
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const openLabel = studioT("studio.remaining.newTerminalSession")
  return <CodevalancheStudioPaneHeader controls={<div className="flex shrink-0 items-center gap-1">{input.controls}</div>}>
    {input.sessions.length > 1 ? (
      <Tabs value={input.activeSessionId ?? ""} onValueChange={input.onSelect}
        ariaLabel={studioT("studio.remaining.terminalSessions")} testId="codevalanche-studio-pty-tabs"
        className="overflow-x-auto [scrollbar-width:none]"
        appearance="chip"
        options={input.sessions.map(({ sessionId, label, cwd }) => ({
          value: sessionId,
          label,
          id: `codevalanche-pty-tab-${terminalSessionDomSuffix(sessionId)}`,
          controls: `codevalanche-pty-panel-${terminalSessionDomSuffix(sessionId)}`,
          buttonProps: { title: cwd, "data-session-id": sessionId },
          trailingAction: <Button variant="unstyled" size="unstyled"
            className="cv-text-target grid size-[var(--cv-icon)] shrink-0 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface"
            aria-label={studioT("studio.terminal.closeSession", { session: label })}
            data-testid="codevalanche-studio-pty-close" onClick={() => input.onClose(sessionId)}>
            <X aria-hidden className="size-[var(--cv-icon)]" />
          </Button>,
        }))} />
    ) : <CodevalancheStudioPaneTitle>{studioT("studio.activity.terminal")}</CodevalancheStudioPaneTitle>}
    {input.onOpen ? <Button variant="unstyled" size="unstyled" type="button" aria-label={openLabel} title={openLabel}
      data-testid="codevalanche-studio-pty-new" onClick={input.onOpen}
      className="grid size-[var(--cv-control-sm)] shrink-0 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface">
      <Plus aria-hidden className="size-[var(--cv-icon)]" />
    </Button> : null}
  </CodevalancheStudioPaneHeader>
}

export function CodevalancheStudioTerminalDisplayMenu({ display, updateDisplay, children }: {
  display: CodevalancheDesktopTerminalDisplaySettings
  updateDisplay: (patch: Partial<CodevalancheDesktopTerminalDisplaySettings>) => void
  children?: ReactNode
}) {
  const { t: studioT, translator: studioTranslator } = useCodevalancheStudioLocalization()
  const { cursorStyle, cursorBlink, copyOnSelect, scrollbackLines } = display
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="unstyled" size="unstyled"
          type="button"
          aria-label={studioT("studio.core.terminalMoreActions")}
          title={studioT("studio.core.terminalMoreActions")}
          data-testid="codevalanche-studio-pty-more"
          className="grid size-[var(--cv-control-sm)] shrink-0 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface"
        >
          <MoreVertical className="size-[var(--cv-icon)]" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={8} className="w-64">
        {children}
        {/* How the terminal draws (owner, 14 Oct 2026, as in Claude's
            terminal). Each choice applies at once to the terminal on
            screen and is kept in the settings file. */}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="codevalanche-studio-pty-cursor-style">
            <Terminal className="size-[var(--cv-icon)]" />
            {studioT("studio.terminal.menu.cursorStyle")}
          </DropdownMenuSubTrigger>
          <DropdownMenuPortal>
            <DropdownMenuSubContent className="w-44">
              <DropdownMenuRadioGroup
                value={cursorStyle}
                onValueChange={(value) => { if (isTerminalCursorStyle(value)) updateDisplay({ cursorStyle: value }) }}
              >
                {CODEVALANCHE_DESKTOP_TERMINAL_CURSOR_STYLES.map((style) => (
                  <DropdownMenuRadioItem key={style} value={style}>
                    {studioT(CURSOR_STYLE_LABEL_KEYS[style])}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuPortal>
        </DropdownMenuSub>
        <DropdownMenuCheckboxItem
          checked={cursorBlink}
          onCheckedChange={(checked) => updateDisplay({ cursorBlink: checked === true })}
          data-testid="codevalanche-studio-pty-cursor-blink"
        >
          {studioT("studio.terminal.menu.cursorBlink")}
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem
          checked={copyOnSelect}
          onCheckedChange={(checked) => updateDisplay({ copyOnSelect: checked === true })}
          data-testid="codevalanche-studio-pty-copy-on-select"
        >
          {studioT("studio.terminal.menu.copyOnSelect")}
        </DropdownMenuCheckboxItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="codevalanche-studio-pty-scrollback">
            <History className="size-[var(--cv-icon)]" />
            {studioT("studio.terminal.menu.scrollback")}
          </DropdownMenuSubTrigger>
          <DropdownMenuPortal>
            <DropdownMenuSubContent className="w-44">
              <DropdownMenuRadioGroup
                value={String(scrollbackLines)}
                onValueChange={(value) => {
                  const lines = readTerminalScrollbackLines(value)
                  if (lines !== null) updateDisplay({ scrollbackLines: lines })
                }}
              >
                {CODEVALANCHE_DESKTOP_TERMINAL_SCROLLBACK_LINES.map((lines) => (
                  <DropdownMenuRadioItem key={lines} value={String(lines)}>
                    {studioT("studio.terminal.menu.scrollbackLines", {
                      lines: formatCodevalancheStudioNumber(lines, studioTranslator),
                    })}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuPortal>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function CodevalancheStudioTerminalShellNotice({ resolution, onRetry }: {
  resolution: CodevalancheDesktopIntegratedShellResolution
  onRetry: () => void
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const { shell, unavailablePreference, reason } = resolution
  if (reason !== "preference_not_detected" && reason !== "none_detected") return null
  return (
    <Banner tone="info" role="status" aria-live="polite" dir="auto"
      data-testid="codevalanche-studio-pty-shell-preference-notice"
      actionPlacement="end"
      action={<Button type="button" size="sm" variant="outline" onClick={onRetry}>{studioT("studio.core.retry")}</Button>}
    >
      {unavailablePreference && shell ? (
        <span>
          {studioT("studio.terminal.shellUnavailable")}{" "}
          <bdi dir="ltr">{CODEVALANCHE_DESKTOP_SHELL_LABELS[unavailablePreference]} → {CODEVALANCHE_DESKTOP_SHELL_LABELS[shell]}</bdi>
        </span>
      ) : settingsT("settings.terminal.integratedShellNoneDetected")}
    </Banner>
  )
}

export function CodevalancheStudioTerminalEmptyState({ onNewSession }: { onNewSession?: () => void }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const message = studioT("studio.remaining.noTerminalSessionOpen")
  const className = "absolute inset-0 content-center justify-items-center"
  return onNewSession
    ? <EmptyState message={message} actionLabel={studioT("studio.remaining.newTerminalSession")} onAction={onNewSession} className={className} />
    : <EmptyState variant="inline" message={message} className={`${className} grid text-platform-caption text-[var(--cv-fg-muted)]`} />
}
