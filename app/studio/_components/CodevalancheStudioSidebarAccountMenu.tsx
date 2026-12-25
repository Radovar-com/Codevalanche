"use client"
import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest"
import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

import { useEffect, useMemo, useState } from "react"
import {
  Keyboard,
  Languages,
  LogOut,
  MessageSquare,
  Settings,
  Smartphone,
  Sparkles,
  CircleUser as UserCircle,
  FolderOpen,
  UserPlus,
} from "@/components/ui/icons"

import {
  buildCodevalancheStudioAccountDisplay,
  type CodevalancheStudioAccountSettings,
} from "@/app/studio/_components/codevalancheStudioAccountDisplay"
import { CodevalancheStudioAccountRestoreNotice } from "@/app/studio/_components/CodevalancheStudioAccountRestoreNotice"
import { CodevalancheStudioSidebarUpdateNotice } from "@/app/studio/_components/CodevalancheStudioSidebarUpdateNotice"
import { CODEVALANCHE_RELEASE_HISTORY_URL } from "@/app/studio/_components/codevalancheStudioExternalLinkOpen"
import { CodevalancheStudioSidebarSetupNotice } from "@/app/studio/_components/CodevalancheStudioSidebarSetupNotice"
import { CodevalancheStudioSidebarHostPressureNotice } from "@/app/studio/_components/CodevalancheStudioSidebarHostPressureNotice"
import { forceStopCodevalancheHostLoadRun, useCodevalancheHostLoadStopTarget } from "@/app/studio/_components/codevalancheHostLoadForceStop"
import type { CodevalancheDesktopSettingsSection } from "@/app/studio/_components/codevalancheDesktopSettingsPanelModel"
import { normalizeCodevalancheDesktopProfileSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import { CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, createCodevalancheDesktopSettingsReader, settingsClient } from "@/lib/desktop/settings/index.ts"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { useCodevalancheMobileBridgeStatus } from "@/app/studio/_components/useCodevalancheMobileBridgeStatus"
import { useCodevalanchePhoneCompanionEnabled } from "@/app/studio/_components/useCodevalanchePhoneCompanionFeature"
import { requestCodevalancheAccountEntry } from "@/lib/codevalanche/session/codevalancheAccountEntryClient"
import { CodevalancheAccountWorkNotice } from "@/app/studio/_components/CodevalancheAccountWorkNotice"
import { resolveFeedbackServiceOrigin } from "@/lib/codevalanche/session/codevalancheServiceOrigin.ts"
import { recordDesktopAccountEvent } from "@/lib/codevalanche/session/codevalancheDesktopAccountAnalytics"
import {
  openCodevalancheDesktopExternalWithBrowserFallback,
  resolveCodevalancheDesktopExternalHost,
} from "@/lib/desktop/codevalancheDesktopHostContract"
import {
  PLATFORM_FOCUS_RING_INSET_CLASS,
  PLATFORM_TRANSITION_COLORS_CLASS,
} from "@/lib/ui/interaction-styles"
import { cn } from "@/lib/utils"

/** This PC's load notice, with Force stop aimed at each conversation's live run. */
function SidebarHostPressureNotice() {
  const stopTarget = useCodevalancheHostLoadStopTarget()
  return <CodevalancheStudioSidebarHostPressureNotice forceStop={forceStopCodevalancheHostLoadRun} stopTarget={stopTarget} />
}

export function CodevalancheStudioSidebarAccountMenu(input: {
  compact?: boolean
  navigationRail?: boolean
  onOpenSettingsSection: (section: CodevalancheDesktopSettingsSection) => void
  onLogout: () => void
}) {
  const { session, isLoading: isSessionLoading } = useCodevalancheSession()
  // The phone companion is a preview flag (codevalancheFeatureFlags.ts): off,
  // the phone button is not drawn and the bridge is not even polled.
  const phoneCompanionEnabled = useCodevalanchePhoneCompanionEnabled()
  const mobileBridge = useCodevalancheMobileBridgeStatus(phoneCompanionEnabled)
  // Paired is not connected (audit B, D13): the words follow what the bridge
  // can actually vouch for.
  const mobilePresenceLabel = mobileBridge.presence === "online"
    ? studioT("studio.core.mobileConnected")
    : mobileBridge.presence === "paired"
      ? studioT("studio.core.mobilePairedNotConnected")
      : mobileBridge.presence === "off"
        ? studioT("studio.core.mobileAccessOff")
        : studioT("studio.core.mobileNotConnected")
  const [accountSettings, setAccountSettings] = useState<CodevalancheStudioAccountSettings | null>(null)
  const [accountError, setAccountError] = useState<string | null>(null)
  const hostedAccountOrigin = resolveFeedbackServiceOrigin(process.env.NEXT_PUBLIC_CODEVALANCHE_ACCOUNTS_ORIGIN)
  useEffect(() => { void recordDesktopAccountEvent("app_opened") }, [])
  function showAccountEntryResult(result: { ok: boolean; error: string | null }) {
    setAccountError(result.ok ? null : result.error === "account_service_unconfigured"
      ? studioT("studio.account.signInNotConfigured")
      : studioT("studio.account.signInFailed"))
  }
  // The translator is a dependency: "Guest" is a word of the interface
  // language, and memoizing it without the language kept the English word the
  // first render drew after the person's language arrived.
  const { translator: localeTranslator } = useCodevalancheStudioLocalization()
  const accountDisplay = useMemo(
    () => buildCodevalancheStudioAccountDisplay({ session, settings: isSessionLoading ? null : accountSettings }),
    [accountSettings, isSessionLoading, session, localeTranslator],
  )

  useEffect(() => {
    // A failed read answers with default settings; the reader drops it, so the
    // name and photo stay, and an older answer never replaces a newer one.
    const reader = createCodevalancheDesktopSettingsReader({
      read: () => settingsClient.fetchCodevalancheDesktopSettings(codevalancheRouteFetch),
      select: (result) => normalizeCodevalancheDesktopProfileSettings(result.settings.profile),
      publish: setAccountSettings,
    })
    void reader.load()
    window.addEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, reader.handleChanged)
    return () => {
      reader.cancel()
      window.removeEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, reader.handleChanged)
    }
  }, [session?.tenantId, session?.userId])

  const notices = <>
      {accountError ? <p role="alert" className="px-2 py-1 text-xs text-[var(--cv-danger)]">{accountError}</p> : null}
      <CodevalancheStudioAccountRestoreNotice />
      <SidebarHostPressureNotice />
      {!input.navigationRail && <CodevalancheStudioSidebarUpdateNotice />}
      <CodevalancheStudioSidebarSetupNotice />
  </>
  return (
    <div className="mt-1 shrink-0">
      {!input.compact && notices}
      {input.navigationRail && <CodevalancheStudioSidebarUpdateNotice placement="compact-rail" />}
      <div className={cn("flex min-w-0 items-center gap-1 px-1 py-1", input.compact && "flex-col-reverse", input.navigationRail && "cv-studio-navigation-account")}>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="unstyled"
              size="unstyled"
              type="button"
              title={accountDisplay.detail}
              data-testid="codevalanche-sidebar-account-trigger"
              aria-label={input.compact ? accountDisplay.name : undefined}
              className={cn(
                input.navigationRail
                  ? "cv-studio-rail-button"
                  : cn(
                    "flex h-[var(--cv-control-md)] min-w-0 flex-1 items-center justify-start gap-2 overflow-hidden rounded-[var(--cv-radius-control)] px-1 text-left ui-hover-surface data-[state=open]:bg-[var(--cv-surface-hover)]",
                    input.compact && "max-w-full px-0",
                  ),
                PLATFORM_TRANSITION_COLORS_CLASS,
                PLATFORM_FOCUS_RING_INSET_CLASS,
              )}
            >
              {/* One avatar for both states. Signed OUT used to draw a generic
                  person glyph, which reads as a placeholder rather than as an
                  account; `accountDisplay.initials` is already "G" for Guest,
                  so the same initials tile serves both and the row stops
                  changing shape on sign-in. The border is what still says
                  "not signed in" (owner direction 2026-08-30). */}
              <span
                className={cn(
                  "flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--ui-bg-surface-muted)] font-semibold",
                  input.navigationRail ? "size-[22px] text-[11px] leading-none" : "size-[var(--cv-control-md)] text-platform-label",
                  accountDisplay.isSignedIn
                    ? "text-[var(--cv-fg)]"
                    : "border border-[var(--cv-border-subtle)] text-[var(--cv-fg-muted)]",
                )}
              >
                {accountDisplay.avatarUrl ? (
                  <img
                    src={accountDisplay.avatarUrl}
                    alt=""
                    className="h-full w-full object-cover"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  accountDisplay.initials
                )}
              </span>
              {!input.compact && <span className="min-w-0 flex-1">
                <span
                  data-testid="codevalanche-sidebar-account-name"
                  title={accountDisplay.name}
                  className="block truncate text-platform-label font-medium text-[var(--cv-fg)]"
                >
                  {accountDisplay.name}
                </span>
              </span>}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            sideOffset={8}
            className="w-[calc(var(--cv-u)*224)] rounded-[var(--cv-radius-panel)] border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-1 shadow-md"
          >
            {input.compact && notices}
            <DropdownMenuItem onSelect={() => input.onOpenSettingsSection("profile")} className="flex min-w-0 items-center gap-2 rounded-[var(--cv-radius-control)] px-2 py-2">
              <span className="flex h-[var(--cv-control-sm)] w-7 shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--ui-bg-surface-muted)] text-platform-caption font-semibold text-[var(--codevalanche-neutral-700)]">
                {accountDisplay.avatarUrl ? (
                  <img
                    src={accountDisplay.avatarUrl}
                    alt=""
                    className="h-full w-full object-cover"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  accountDisplay.initials
                )}
              </span>
              <span className="min-w-0">
                <span className="block truncate text-platform-label font-medium text-[var(--codevalanche-neutral-900)]">
                  {accountDisplay.name}
                </span>
                <span className="block truncate text-xs text-[var(--codevalanche-neutral-600)]">
                  {accountDisplay.detail}
                </span>
              </span>
            </DropdownMenuItem>
            <DropdownMenuSeparator className="my-1" />
            <DropdownMenuItem
              className="h-8 rounded-[var(--cv-radius-control)] text-platform-label"
              onSelect={() => void openCodevalancheWhatsNew()}
            >
              <Sparkles className="size-[var(--cv-icon)]" />{studioT("studio.core.whatsNew")}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="h-8 rounded-[var(--cv-radius-control)] text-platform-label"
              onSelect={() => input.onOpenSettingsSection("shortcuts")}
            >
              <Keyboard className="size-[var(--cv-icon)]" />{studioT("studio.core.keyboardShortcuts")}
            </DropdownMenuItem>
            {/* Language lives inside General rather than in a section of its
                own, so this opens the section that actually holds the selector
                instead of a section named after it that does not exist. */}
            <DropdownMenuItem
              className="h-8 rounded-[var(--cv-radius-control)] text-platform-label"
              onSelect={() => input.onOpenSettingsSection("general")}
            >
              <Languages className="size-[var(--cv-icon)]" />{studioT("studio.core.language")}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="h-8 rounded-[var(--cv-radius-control)] text-platform-label"
              onSelect={() => input.onOpenSettingsSection("feedback")}
            >
              <MessageSquare className="size-[var(--cv-icon)]" />{studioT("studio.core.feedback")}
            </DropdownMenuItem>
            <DropdownMenuSeparator className="my-1" />
            {accountDisplay.isSignedIn ? (
              <>
                {session?.guestProjects ? (
                  <DropdownMenuItem className="h-8 rounded-[var(--cv-radius-control)] text-platform-label" onSelect={input.onLogout}>
                    <FolderOpen className="size-[var(--cv-icon)]" />{studioT("studio.account.seeGuestProjects")}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem className="h-8 rounded-[var(--cv-radius-control)] text-platform-label" onSelect={input.onLogout}>
                  <LogOut className="size-[var(--cv-icon)]" />{studioT("studio.core.logOut")}
                </DropdownMenuItem>
              </>
            ) : (
              <>
                <CodevalancheAccountWorkNotice />
                <DropdownMenuItem className="h-8 rounded-[var(--cv-radius-control)] text-platform-label" onSelect={() => void requestCodevalancheAccountEntry("signin").then(showAccountEntryResult)}>
                  <UserCircle className="size-[var(--cv-icon)]" />{studioT("studio.core.signIn")}
                </DropdownMenuItem>
                <DropdownMenuItem className="h-8 rounded-[var(--cv-radius-control)] text-platform-label" onSelect={() => void requestCodevalancheAccountEntry("signup").then(showAccountEntryResult)}>
                  <UserPlus className="size-[var(--cv-icon)]" />{studioT("studio.core.createAccount")}
                </DropdownMenuItem>
              </>
            )}
            {hostedAccountOrigin ? <DropdownMenuItem className="h-8 rounded-[var(--cv-radius-control)] text-platform-label" onSelect={() => void openCodevalancheDesktopExternalWithBrowserFallback(resolveCodevalancheDesktopExternalHost(window), `${hostedAccountOrigin}/account`, (url, target, features) => window.open(url, target, features))}><UserCircle className="size-[var(--cv-icon)]" />{studioT("studio.sidebar.manageAccountOnWebsite")}</DropdownMenuItem> : null}
          </DropdownMenuContent>
        </DropdownMenu>
        {/* Phone pairing, one click from where the user already looks for
            application state. The dot is the whole point: pairing happens on
            the phone, so the desktop has to say out loud whether it took.
            It renders on every host, including one with no bridge running:
            "no bridge" IS "not connected", and the button still goes somewhere
            useful — Connections, which is where pairing starts (owner
            2026-08-31). Hidden entirely while the phone companion preview
            flag is off (owner, 17 Oct 2026). */}
        {phoneCompanionEnabled ? (
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            aria-label={`${studioT("studio.core.mobileConnection")}. ${mobilePresenceLabel}`}
            title={mobilePresenceLabel}
            onClick={() => input.onOpenSettingsSection("connections")}
            className={cn(
              "flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--cv-radius-control)] ui-hover-surface",
              input.navigationRail && "cv-studio-rail-button",
              PLATFORM_TRANSITION_COLORS_CLASS,
              PLATFORM_FOCUS_RING_INSET_CLASS,
            )}
          >
            {/* The glyph itself carries the state. A notification dot in the
                corner reads as "something new happened"; this is a standing
                condition, not an event, so the outline is what changes. */}
            <Smartphone
              data-mobile-bridge-state={mobileBridge.presence}
              className={cn(
                "size-[var(--cv-icon)]",
                // Green only for a phone heard from just now; a paired phone
                // that is away, or access that is simply off, is neutral —
                // neither is a fault (audit B, D13). Amber is kept for access
                // that is on with nothing paired.
                mobileBridge.presence === "online"
                  ? "text-[var(--cv-success,var(--cv-color-account-success-fallback))]"
                  : mobileBridge.presence === "not-paired"
                    ? "text-[var(--cv-warning,var(--cv-color-account-warning-fallback))]"
                    : "text-[var(--cv-fg-muted)]",
              )}
            />
          </Button>
        ) : null}
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          aria-label={studioT("studio.core.settings")}
          data-testid={PLAYLIST_TEST_IDS.settingsOpen}
          title={studioT("studio.core.settings")}
          onClick={() => input.onOpenSettingsSection("general")}
          className={cn(
            "flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface",
            input.navigationRail && "cv-studio-rail-button",
            PLATFORM_TRANSITION_COLORS_CLASS,
            PLATFORM_FOCUS_RING_INSET_CLASS,
          )}
        >
          <Settings className="size-[var(--cv-icon)]" />
        </Button>
      </div>
    </div>
  )
}

/**
 * The release notes on our own site.
 *
 * This entry used to be "Help" pointing at OpenAI's Codex help centre, and
 * Contact Support next to it opened a mailto for an OpenAI address — both
 * inherited from the harness this product was built beside, and both sending a
 * Codevalanche user to a company that cannot answer for it. Support now lands
 * in Settings, and this one lands on the changelog Codevalanche publishes.
 */
async function openCodevalancheWhatsNew() {
  const desktop = resolveCodevalancheDesktopExternalHost(window)
  const url = CODEVALANCHE_RELEASE_HISTORY_URL
  await openCodevalancheDesktopExternalWithBrowserFallback(
    desktop,
    url,
    (targetUrl, target, features) => window.open(targetUrl, target, features),
  )
}
