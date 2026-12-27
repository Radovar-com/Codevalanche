"use client"

import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

import { useId, useRef, useState, type KeyboardEvent } from "react"
import { useBrowserRemoteSurface } from "../../../lib/browser-remote/BrowserRemoteSurfaceContext.tsx"
import { ErrorNotice, Ban, Check, ChevronDown, CircleHelp, Eye, FilePenLine, ListChecks, MousePointerClick, Shield, ShieldAlert, ShieldCheck, Sparkles, Warning, RefreshCw } from "@/components/ui/icons"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuItem,
  DropdownMenuItemIndicator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/app/_components/Spinner"
import { findCodevalancheHarness } from "@/lib/ai/codevalancheHarnessRegistry"
import {
  createCodevalancheNativePermissionFromCatalog,
  type CodevalancheNativePermission,
  type CodevalancheNativePermissionCatalog,
} from "@/lib/ai/codevalancheNativePermission"
import { formatCodevalancheStudioNativePermissionLabel } from "@/lib/localization/codevalancheStudioControlLocalization"
import {
  resolveCodevalancheStudioNativePermissionPickerView,
  type CodevalancheStudioHarnessModeStatus,
  type CodevalancheStudioNativePermissionDiscoveryStatus,
  type CodevalancheStudioNativePermissionPickerRow,
  type CodevalancheStudioNativePermissionVocabulary,
} from "./codevalancheStudioNativePermissionModel"
import type { CodevalancheStudioNativePermissionIcon } from "./codevalancheStudioPermissionModes"
import type { CodevalancheHarnessPermissionModeReport } from "@/lib/agent/codevalancheHarnessPermissionModeReport"
import { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID } from "@/lib/ai/codevalancheNativePermission"
import {
  useCodevalancheStudioHarnessPermissionMode,
  type CodevalancheStudioHarnessModeScope,
} from "./useCodevalancheStudioHarnessPermissionMode"

const PERMISSION_MENU_CLASS = "w-[calc(var(--cv-u)*224)] max-w-[calc(100vw-var(--cv-space-8))] rounded-xl p-1"

function readRowLabel(row: {
  labelKey: CodevalancheStudioNativePermissionPickerRow["labelKey"]
  fallbackLabel: string | null
}): string {
  return row.labelKey ? studioT(row.labelKey) : row.fallbackLabel || ""
}

export function CodevalancheStudioNativePermissionPicker(input: {
  harnessId: string | null
  catalog: CodevalancheNativePermissionCatalog | null
  value: CodevalancheNativePermission | null
  policyReady: boolean
  preferredProfileId: string | null
  vocabulary: CodevalancheStudioNativePermissionVocabulary | null
  discoveryStatus?: CodevalancheStudioNativePermissionDiscoveryStatus
  disabled?: boolean
  side?: "top" | "bottom"
  /**
   * The composer's narrow bucket: the chip is its icon alone, so the run bar
   * stays one row. The mode is still the trigger's accessible name and title.
   */
  compact?: boolean
  /**
   * For a surface where the mode must be chosen explicitly (Automations): while
   * `value` is null the trigger reads this instead of a mode, and no row is
   * checked. The composer never passes it: with nothing picked it shows the mode
   * the harness itself reports.
   */
  unselectedLabel?: string
  /** The mode the harness reported for this conversation's latest run, if any (shown while nothing is picked). */
  reportedMode?: CodevalancheHarnessPermissionModeReport | null
  /** A picker intent made after native admission belongs to the next turn. */
  hasPendingSelection?: boolean
  /** Where a run would go: lets the picker ask the harness, before any run, which mode it starts in. */
  harnessModeScope?: CodevalancheStudioHarnessModeScope | null
  /** The harness's own mode, already read by the surface (it needs it too); the picker then reads nothing itself. */
  harnessModeState?: { readonly mode: CodevalancheHarnessPermissionModeReport | null; readonly status: CodevalancheStudioHarnessModeStatus } | null
  onChange: (permission: CodevalancheNativePermission) => void
  onRetry?: () => void
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const browserRemote = useBrowserRemoteSurface()
  const descriptionPrefix = `codevalanche-native-permission-description-${useId()}`
  // Nothing bound, nothing to check, nothing to show: the chip appears once a
  // model (and so a harness) is selected. Hooks above stay unconditional.
  const idle = input.discoveryStatus === "idle" && !input.harnessId
  const showReportedMode = Boolean(input.reportedMode?.harnessId === input.harnessId
    && !input.hasPendingSelection && !input.unselectedLabel)
  const requestedProfileId = showReportedMode ? CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID
    : input.value?.value ?? input.preferredProfileId
  // Owner, 11 Oct 2026: with nothing picked, the harness's own mode is shown,
  // as the harness says it; asked only while that is what would apply.
  const ownHarnessMode = useCodevalancheStudioHarnessPermissionMode({
    harnessId: input.harnessId,
    scope: input.harnessModeState ? null : input.harnessModeScope,
    reportedMode: input.harnessModeState ? null : input.reportedMode,
    enabled: !input.harnessModeState && !idle && !showReportedMode
      && (requestedProfileId === null || requestedProfileId === CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID),
  })
  const harnessMode = input.harnessModeState ?? ownHarnessMode
  const view = resolveCodevalancheStudioNativePermissionPickerView({
    harnessId: input.harnessId,
    catalog: input.catalog,
    selectedProfileId: requestedProfileId,
    vocabulary: input.vocabulary,
    policyReady: input.policyReady,
    discoveryStatus: input.discoveryStatus,
    harnessMode: harnessMode.mode,
    harnessModeStatus: harnessMode.status,
  })
  const canSelect = input.policyReady && view.rows.length > 0 && input.disabled !== true
  // The trigger names the mode in force: the picked one, or with nothing
  // picked the harness's own — unless the caller asked for an explicit choice,
  // in which case it says so instead.
  const awaitingExplicitChoice = input.value === null && Boolean(input.unselectedLabel)
  const pickedProfileId = !showReportedMode && input.value?.value
    && input.value.value !== CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID
    && view.rows.some((row) => row.id === input.value?.value)
    ? input.value.value
    : null
  const checkedProfileId = pickedProfileId ?? (awaitingExplicitChoice ? null : view.checkedProfileId)
  // A qualified PC catalog already admits the harness's own default. The
  // independent mode-name read is display only: keep its busy indicator, but
  // do not call it a pending permission policy beside an enabled Send.
  const readingHarnessMode = browserRemote && input.policyReady && view.unpicked
    && view.rows.length > 0 && !harnessMode.mode && harnessMode.status === "loading"
  const triggerLabel = awaitingExplicitChoice && !view.canRetry
    ? input.unselectedLabel as string
    : readingHarnessMode ? "" : readRowLabel(view.trigger)
  const triggerDescription = studioT(readingHarnessMode ? "studio.core.nativeHarnessPermissions" : view.trigger.descriptionKey)
  // Nothing chosen on an explicit-choice surface: the trigger names no mode
  // and borrows no mode's icon.
  const showsUnselectedLabel = awaitingExplicitChoice && canSelect
  // The mode the run would carry, in the harness's own spelling, for tests and
  // diagnostics (`data-permission-source="harness"` while it is the harness's
  // own setting); empty while nothing is known or a choice is still pending.
  const effectiveModeId = pickedProfileId
    ?? (awaitingExplicitChoice ? "" : view.unpicked ? harnessMode.mode?.modeId ?? "" : checkedProfileId ?? "")

  if (idle || view.hidden) return null

  if (view.canRetry) {
    // 9 Nov 2026 (ui-1141): reading the modes failed. This used to be a red
    // button with no chevron that only re-asked, so a project whose read kept
    // failing could never change its mode. It is the same menu as always: the
    // warning and "Try again" are inside it, never instead of it.
    return (
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button variant="unstyled" size="unstyled"
            ref={triggerRef}
            type="button"
            data-testid="codevalanche-native-permission-picker"
            data-permission-tone="warning"
            data-browser-permission-read={browserRemote ? "unavailable" : undefined}
            aria-label={triggerLabel
              ? formatCodevalancheStudioNativePermissionLabel(findCodevalancheHarness(input.harnessId ?? "")?.label ?? "Codex", triggerLabel)
              : triggerDescription}
            title={triggerDescription}
            className="inline-flex h-8 min-w-0 max-w-full items-center gap-1 rounded-lg px-2 text-platform-caption font-medium text-[var(--cv-fg-muted)] ui-hover-surface data-[state=open]:bg-[var(--cv-surface-hover)]"
          >
            <PermissionIcon kind={view.trigger.icon} className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />
            {input.compact || !triggerLabel ? null : <span className="min-w-0 truncate">{triggerLabel}</span>}
            <ChevronDown aria-hidden="true" className="cv-chevron size-[var(--cv-icon)] shrink-0" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side={input.side ?? "top"}
          align="start"
          sideOffset={6}
          collisionPadding={12}
          aria-label={studioT("studio.core.nativeHarnessPermissions")}
          className={PERMISSION_MENU_CLASS}
        >
          <p role="alert" data-testid="codevalanche-native-permission-unavailable"
            className="flex items-start gap-2 px-3 py-2 text-platform-caption text-[var(--cv-fg-muted)]">
            <span className="flex h-[1lh] shrink-0 items-center"><Warning aria-hidden="true" className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" /></span>
            <span>{studioT("studio.permission.status.unavailable.notice")}</span>
          </p>
          {input.onRetry ? (
            <DropdownMenuItem data-testid="codevalanche-native-permission-retry"
              onSelect={() => input.onRetry?.()}
              className="min-h-10 px-3 py-2 text-platform-label font-medium">
              <RefreshCw className="size-[var(--cv-icon)]" />
              {studioT("studio.core.tryAgain")}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    )
  }

  function handlePermissionChange(value: string) {
    if (!input.policyReady) return
    const selected = createCodevalancheNativePermissionFromCatalog({
      catalog: input.catalog,
      harnessId: input.harnessId,
      profileId: value,
    })
    if (!selected) return
    input.onChange(selected)
  }

  // Digits select the row that shows them; Enter confirms the focused row and
  // Escape closes, both of which Radix already owns.
  function handleContentKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (!/^[1-9]$/u.test(event.key)) return
    const row = view.rows.find((candidate) => candidate.hotkey === Number(event.key))
    if (!row) return
    event.preventDefault()
    handlePermissionChange(row.id)
    setOpen(false)
  }

  const trigger = (
    <Button variant="unstyled" size="unstyled"
      ref={triggerRef}
      type="button"
      disabled={!canSelect}
      // A trigger that names no mode (the harness has not said yet) is the
      // control itself: its accessible name is the control's own.
      aria-label={triggerLabel
        ? formatCodevalancheStudioNativePermissionLabel(
          findCodevalancheHarness(input.harnessId ?? "")?.label ?? "Codex",
          triggerLabel,
        )
        : triggerDescription}
      title={showsUnselectedLabel ? triggerLabel : triggerDescription}
      data-testid="codevalanche-native-permission-picker"
      aria-busy={browserRemote && (readingHarnessMode || (!input.policyReady && !view.canRetry)) || undefined}
      data-browser-permission-read={browserRemote ? !input.policyReady ? view.canRetry ? "unavailable" : "policy" : readingHarnessMode ? "mode" : "settled" : undefined}
      data-permission-mode={effectiveModeId}
      data-permission-source={view.unpicked && !pickedProfileId && !awaitingExplicitChoice ? "harness" : undefined}
      data-permission-tone={view.trigger.tone}
      data-permission-compact={input.compact ? "true" : undefined}
      className={`inline-flex h-8 min-w-0 max-w-full items-center gap-1 rounded-lg px-2 text-platform-caption font-medium ui-hover-surface data-[state=open]:bg-[var(--cv-surface-hover)] disabled:cursor-default disabled:opacity-70 ${
        view.trigger.tone === "warning" ? "text-[var(--cv-warning)]" : "text-[var(--cv-fg-muted)]"
      }`}
    >
      <PermissionIcon kind={showsUnselectedLabel ? "native" : view.trigger.icon} className="size-[var(--cv-icon)] shrink-0" />
      {input.compact || !triggerLabel ? null : <span className="min-w-0 truncate">{triggerLabel}</span>}
      {canSelect ? (
        <ChevronDown
          aria-hidden="true"
          className="cv-chevron size-[var(--cv-icon)] shrink-0"
        />
      ) : null}
    </Button>
  )

  if (view.rows.length === 0) return trigger

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        {trigger}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side={input.side ?? "top"}
        align="start"
        sideOffset={6}
        collisionPadding={12}
        onKeyDown={handleContentKeyDown}
        onPointerDownOutside={(event) => {
          // During close motion the old menu still listens outside. Its own
          // trigger already toggles open; dismissing that click would close it again.
          if (event.target instanceof Node && triggerRef.current?.contains(event.target)) event.preventDefault()
        }}
        aria-label={studioT("studio.core.nativeHarnessPermissions")}
        className={PERMISSION_MENU_CLASS}
      >
        <DropdownMenuRadioGroup value={checkedProfileId ?? ""} onValueChange={handlePermissionChange}>
          {view.rows.map((row) => (
            <DropdownMenuRadioItem
              indicator="custom"
              key={row.id}
              value={row.id}
              title={row.id}
              data-testid={PLAYLIST_TEST_IDS.permissionOption(row.id)}
              data-permission-mode={row.id}
              data-permission-tone={row.tone}
              aria-describedby={`${descriptionPrefix}-${encodeURIComponent(row.id)}`}
              className="min-h-10 w-full items-start px-3 py-2 text-start text-platform-label data-[state=checked]:bg-[var(--cv-surface-hover)]"
            >
              <span className="flex h-[1lh] shrink-0 items-center">
                <PermissionIcon
                  kind={row.icon}
                  className={`size-[var(--cv-icon)] shrink-0 ${row.tone === "warning" ? "text-[var(--cv-warning)]" : "text-[var(--cv-fg-muted)]"}`}
                />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className={`block min-w-0 truncate text-platform-label font-medium ${row.tone === "warning" ? "text-[var(--cv-warning)]" : "text-[var(--cv-fg)]"}`}>
                    {readRowLabel(row)}
                  </span>
                  {/* Carbon (25 Nov 2026): the check sits right after the name it confirms. */}
                  <DropdownMenuItemIndicator className="inline-flex shrink-0 items-center">
                    <Check className={`size-[var(--cv-icon)] shrink-0 ${row.tone === "warning" ? "text-[var(--cv-warning)]" : "text-[var(--cv-accent)]"}`} />
                  </DropdownMenuItemIndicator>
                </span>
                <span
                  id={`${descriptionPrefix}-${encodeURIComponent(row.id)}`}
                  className="block text-platform-caption text-[var(--cv-fg-muted)]"
                >
                  {studioT(row.descriptionKey)}
                </span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function PermissionIcon(input: {
  kind: CodevalancheStudioNativePermissionIcon
  className: string
}) {
  if (input.kind === "ask") return <CircleHelp aria-hidden="true" className={input.className} />
  if (input.kind === "approve") return <ShieldCheck aria-hidden="true" className={input.className} />
  if (input.kind === "full") return <ShieldAlert aria-hidden="true" className={input.className} />
  if (input.kind === "manual") return <MousePointerClick aria-hidden="true" className={input.className} />
  if (input.kind === "edits") return <FilePenLine aria-hidden="true" className={input.className} />
  if (input.kind === "auto") return <Sparkles aria-hidden="true" className={input.className} />
  if (input.kind === "dont-ask") return <Ban aria-hidden="true" className={input.className} />
  if (input.kind === "plan") return <ListChecks aria-hidden="true" className={input.className} />
  if (input.kind === "read-only") return <Eye aria-hidden="true" className={input.className} />
  if (input.kind === "bypass") return <Warning aria-hidden="true" className={input.className} />
  if (input.kind === "error") return <ErrorNotice aria-hidden="true" className={input.className} />
  if (input.kind === "loading") return <Spinner size="sm" aria-hidden={true} className={`cv-permission-loading ${input.className}`} />
  return <Shield aria-hidden="true" className={input.className} />
}
