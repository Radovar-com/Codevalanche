"use client"
import { MenuSurface } from "@/components/ui/dropdown-menu"
import { DialogSurface } from "@/components/ui/dialog"
import { normalizeConversationSearchNeedle } from "../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"


import * as React from "react"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { branding } from "@/lib/branding/config"
import Link from "next/link"
import { usePathname } from "next/navigation"
import {
  Bell,
  Download,
  Search,
  WandSparkles,
  X,
} from "@/components/ui/icons"
import type { ComponentType } from "react"

import { Button } from "@/components/ui/button"
import { CenterSearchInput } from "@/app/_components/CenterControls"
import { PLATFORM_SIDEBAR_PANEL_CLASS } from "@/lib/ui/overlay-styles"
import type { PlatformKey } from "@/lib/platforms"
import type { CodevalancheShellNotification } from "@/lib/codevalanche/shellNotifications"
import { updateAffordance as desktopUpdate } from "@/lib/desktop/updates/index.ts"
import { showStudioFeedbackToast } from "@/app/_components/studioFeedbackToast"
import { uiEmptyStateCopy } from "@/lib/ui/copy"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../lib/generated/contracts/workspace-routes/index.ts"

type GlobalSidebarProps = {
  currentPlatform: PlatformKey
  notifications: CodevalancheShellNotification[]
}

const TOP_NAV_HEIGHT_CLASS = "h-14"
const SEARCH_MODAL_CLASS =
  `left-1/2 top-[var(--cv-size-sidebar-toolbar-offset)] w-[var(--cv-size-sidebar-overlay-width)] -translate-x-1/2 ${PLATFORM_SIDEBAR_PANEL_CLASS} p-3 [background:color-mix(in_srgb,var(--ui-bg-surface)_92%,var(--ui-bg-surface-2))] ring-1 ring-black/[0.04]`
const NOTIFICATIONS_POPOVER_CLASS = "right-0 top-[var(--cv-size-global-sidebar-top)]"
const UPDATE_STATUS_POLL_MS = 60_000

const { buildCodevalancheDesktopUpdateAffordance, describeCodevalancheDesktopUpdateNotice } = desktopUpdate
type CodevalancheDesktopUpdateStatus = desktopUpdate.CodevalancheDesktopUpdateStatusLike

const primaryNavigation: Array<{
  href: string
  label: string
  icon: ComponentType<{ className?: string; variant?: "regular" | "active" }>
  isActive: (pathname: string, currentPlatform: PlatformKey) => boolean
}> = [
  {
    href: "/studio",
    label: branding.studioName,
    icon: WandSparkles,
    isActive: (pathname, currentPlatform) =>
      currentPlatform === "codevalanche" || pathname.startsWith("/codevalanche") || pathname.startsWith("/studio"),
  },
]

export function GlobalSidebar({
  currentPlatform,
  notifications: initialNotifications,
}: GlobalSidebarProps) {
  const pathname = usePathname()
  // Declared here rather than beside the early return below because the update
  // poll above depends on it: the effect must not go to the network for a
  // header this path does not render.
  const isCodevalancheStudioDesktopShell = pathname === "/studio"
  const [activePanel, setActivePanel] = React.useState<"closed" | "search" | "notifications">("closed")
  const searchOpen = activePanel === "search"
  const notificationsOpen = activePanel === "notifications"
  const [query, setQuery] = React.useState("")
  const [notifications, setNotifications] = React.useState(initialNotifications)
  const [updateStatus, setUpdateStatus] = React.useState<CodevalancheDesktopUpdateStatus | null>(null)
  const updateAffordance = buildCodevalancheDesktopUpdateAffordance(updateStatus)

  const searchRef = React.useRef<HTMLDivElement>(null)
  const notificationsRef = React.useRef<HTMLDivElement>(null)
  const searchInputRef = React.useRef<HTMLInputElement>(null)

  React.useEffect(() => {
    if (searchOpen) {
      window.requestAnimationFrame(() => searchInputRef.current?.focus())
    }
  }, [searchOpen])

  /**
   * THE UPDATE BADGE'S POLL, AND THE ONE PAGE THAT NEVER SHOWS IT.
   *
   * This header renders `null` on `/studio` (see the early return below), and
   * `StudioLayoutChrome.tsx:393-395` mounts it on exactly that path — so on a
   * Studio boot the component exists only to run this effect. It went to the
   * network at once: on the measured 0.2.7737 boot `d/update/status` started at
   * 519 ms and did not answer until 3 839 ms, holding one of the WebView's six
   * per-host connections for 3.3 s of a boot whose prompt was not admissible
   * until 9 767 ms, for a badge that is not on the page and cannot be clicked
   * (`openUpdateStatus` is reachable only from the markup below).
   *
   * So the poll follows the surface: no header, no read. This is not the boot
   * barrier — deferring would still put the read on the wire the moment the
   * composer opened, for a badge that still is not there — it is the read
   * simply not existing on a page that has no update affordance. Every page
   * that DOES render the header polls exactly as before, at the same interval
   * and from the same effect.
   */
  React.useEffect(() => {
    if (isCodevalancheStudioDesktopShell) return
    let cancelled = false

    async function refreshUpdateStatus() {
      try {
        const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche-desktop/update/status"), {
          cache: "no-store",
        })
        if (!response.ok) return
        const payload = await response.json() as { status?: CodevalancheDesktopUpdateStatus }
        if (!cancelled && payload.status) {
          setUpdateStatus(payload.status)
        }
      } catch {
        if (!cancelled) {
          setUpdateStatus(null)
        }
      }
    }

    // D3: a hidden window asks nothing. The shared visible poll parks a tick
    // that comes due while hidden and reads once on the way back; it stops
    // with the header (cleanup). Idle cost while hidden: zero requests.
    const cancelPoll = startVisibleCompletionScheduledBrowserPoll(refreshUpdateStatus, UPDATE_STATUS_POLL_MS)
    return () => {
      cancelled = true
      cancelPoll()
    }
  }, [isCodevalancheStudioDesktopShell])

  function openSearch() {
    setActivePanel((current) => current === "search" ? "closed" : "search")
  }

  function openNotifications() {
    setActivePanel((current) => current === "notifications" ? "closed" : "notifications")
  }

  function closeSearch() {
    setActivePanel((current) => current === "search" ? "closed" : current)
  }

  function closeNotifications() {
    setActivePanel((current) => current === "notifications" ? "closed" : current)
  }

  // #185: the app's own notice, in the reader's language and plain words.
  // RETIRED HERE: a `window.alert` of English detail lines (commits, the feed
  // URL, "bounded entitlement delivery path").
  function openUpdateStatus() {
    if (!updateAffordance.visible) return
    const message = describeCodevalancheDesktopUpdateNotice(updateAffordance, studioT)
    if (message) showStudioFeedbackToast({ kind: "success", message })
  }
  const updateBadgeLabel = studioT("studio.update.available.status", { version: updateAffordance.latestVersion ?? "" })

  const unreadCount = notifications.filter((notification) => !notification.isRead).length

  const normalizedQuery = normalizeConversationSearchNeedle(query)
  const navResults = normalizedQuery
    ? primaryNavigation.filter((item) => normalizeConversationSearchNeedle(item.label).includes(normalizedQuery))
    : primaryNavigation

  if (isCodevalancheStudioDesktopShell) {
    return null
  }

  return (
    <header
      className={[
        TOP_NAV_HEIGHT_CLASS,
        "relative z-40 shrink-0 border-b border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] shadow-[var(--cv-shadow-global-sidebar-shadow)]",
      ].join(" ")}
    >
      <div className="mx-auto flex h-full w-full max-w-none items-center justify-between gap-3 px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2 md:flex-none md:basis-[var(--cv-size-global-sidebar-basis)] xl:basis-[var(--cv-size-global-sidebar-basis-compact)]">
          <Link
            href="/studio"
            className="grid size-[var(--cv-control-md)] shrink-0 place-items-center rounded-lg bg-[var(--codevalanche-dark-background)] shadow-sm transition hover:bg-[var(--codevalanche-dark-surface)]"
            aria-label={studioT("studio.globalHeader.goToStudio")}
            title={branding.studioName}
          >
            <img src="/codevalanche-mark.svg" alt="" className="h-4 w-auto" aria-hidden="true" />
          </Link>

          {updateAffordance.visible ? (
            <Button
              type="button"
              variant="unstyled"
              onClick={openUpdateStatus}
              className="grid h-8 w-8 shrink-0 place-items-center rounded-full border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface-2)] text-[var(--ui-text-secondary)] shadow-sm transition hover:border-[var(--ui-border-strong)] hover:bg-[var(--ui-bg-surface-hover)] hover:text-[var(--ui-text-primary)]"
              aria-label={updateBadgeLabel}
              title={updateBadgeLabel}
            >
              <Download className="size-[var(--cv-icon)]" />
            </Button>
          ) : null}

          <Button
            type="button"
            variant="unstyled"
            onClick={openSearch}
            className="hidden h-[var(--cv-control-md)] w-[var(--cv-size-global-sidebar-w)] min-w-[var(--cv-size-global-sidebar-min-w)] items-center justify-start gap-2 rounded-full border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface-2)] px-3 text-platform-caption text-[var(--ui-text-secondary)] shadow-none transition hover:border-[var(--ui-border-strong)] hover:bg-[var(--ui-bg-surface-hover)] lg:flex"
            aria-label={studioT("studio.globalHeader.openSearch")}
          >
            <Search className="size-[var(--cv-icon)] shrink-0" />
            <span className="truncate">{studioT("studio.sidebar.search")}</span>
          </Button>
        </div>

        <nav
          className="hidden h-full flex-none items-stretch justify-center gap-1 md:flex"
          aria-label={studioT("studio.globalHeader.primaryNavigation")}
        >
          {primaryNavigation.map((item) => (
            <TopNavLink
              key={item.label}
              href={item.href}
              icon={item.icon}
              label={item.label}
              active={item.isActive(pathname, currentPlatform)}
            />
          ))}
        </nav>

        <div className="flex min-w-0 flex-1 items-center justify-end gap-1 md:flex-none md:basis-[var(--cv-size-global-sidebar-basis)] xl:basis-[var(--cv-size-global-sidebar-basis-compact)]">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={openSearch}
            className="grid size-[var(--cv-control-md)] place-items-center rounded-full text-[var(--ui-text-secondary)] hover:bg-[var(--ui-bg-surface-hover)] hover:text-[var(--ui-text-primary)] lg:hidden"
            aria-label={studioT("studio.globalHeader.openSearch")}
            title={studioT("studio.sidebar.search")}
          >
            <Search className="size-[var(--cv-icon)]" />
          </Button>

          <div ref={notificationsRef} className="relative">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={openNotifications}
              className={[
                "relative grid size-[var(--cv-control-md)] place-items-center rounded-full hover:bg-[var(--ui-bg-surface-hover)]",
                notificationsOpen ? "text-[var(--ui-text-primary)]" : "text-[var(--ui-text-secondary)]",
              ].join(" ")}
              aria-label={studioT("studio.globalHeader.openNotifications")}
              title={studioT("studio.globalHeader.notifications")}
            >
              <Bell className="size-[var(--cv-icon)]" />
              {unreadCount > 0 ? <NotificationBadge value={unreadCount} compact /> : null}
            </Button>
            {notificationsOpen ? (
              <NotificationsPanel
                className={NOTIFICATIONS_POPOVER_CLASS}
                notifications={notifications}
                unreadCount={unreadCount}
                onMarkAsRead={(id) => {
                  setNotifications((previous) =>
                    previous.map((notification) =>
                      notification.id === id ? { ...notification, isRead: true } : notification,
                    ),
                  )
                }}
                onMarkAllAsRead={() => {
                  setNotifications((previous) =>
                    previous.map((notification) => ({ ...notification, isRead: true })),
                  )
                }}
                onClose={closeNotifications}
              />
            ) : null}
          </div>

        </div>
      </div>

      <nav
        className="absolute inset-x-0 top-full flex border-b border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-2 md:hidden"
        aria-label={studioT("studio.globalHeader.primaryNavigation")}
      >
        <div className="flex w-full overflow-x-auto">
          {primaryNavigation.map((item) => (
            <MobileNavLink
              key={item.label}
              href={item.href}
              icon={item.icon}
              label={item.label}
              active={item.isActive(pathname, currentPlatform)}
            />
          ))}
        </div>
      </nav>

      {searchOpen ? (
        <DialogSurface aria-label={studioT("studio.globalHeader.searchPlaceholder")} onClose={closeSearch}><div
          ref={searchRef}
          className={`fixed z-50 ${SEARCH_MODAL_CLASS}`}
        >
          <div className="flex items-center gap-2 border-b border-[var(--ui-border-subtle)] pb-3">
            <CenterSearchInput clearLabel={settingsT("common.clearSearch")}
              ref={searchInputRef}
              value={query}
              onChange={setQuery}
              placeholder={studioT("studio.globalHeader.searchPlaceholder")}
              inputClassName="h-10 rounded-lg text-platform-body"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-lg"
              onClick={closeSearch}
              className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-[var(--ui-text-muted)] hover:bg-[var(--ui-bg-surface-hover)] hover:text-[var(--ui-text-primary)]"
              aria-label={studioT("studio.globalHeader.closeSearch")}
            >
              <X className="size-[var(--cv-icon)]" />
            </Button>
          </div>

          <div className="mt-3 max-h-[var(--cv-size-global-sidebar-max-h)] overflow-y-auto rounded-[var(--ui-radius-xl)]">
            <div className="space-y-3">
              <SearchSection title={studioT("studio.globalHeader.navigation")}>
                {navResults.length ? (
                  navResults.map((item) => (
                    <SearchResultLink
                      key={item.label}
                      href={item.href}
                      icon={item.icon}
                      title={item.label}
                      detail={studioT("studio.globalHeader.primaryWorkspaceArea")}
                      onClick={closeSearch}
                    />
                  ))
                ) : (
                  <EmptyResult />
                )}
              </SearchSection>
            </div>
          </div>
        </div></DialogSurface>
      ) : null}
    </header>
  )
}

function TopNavLink(input: {
  href: string
  icon: ComponentType<{ className?: string; variant?: "regular" | "active" }>
  label: string
  active?: boolean
}) {
  const Icon = input.icon

  return (
    <Link
      href={input.href}
      className={[
        "group relative flex w-[var(--cv-size-global-sidebar-w-compact)] flex-col items-center justify-center gap-1 px-2 text-platform-caption transition-colors duration-150 lg:w-[var(--cv-size-global-sidebar-w-expanded)]",
        input.active
          ? "font-semibold text-[var(--ui-text-primary)]"
          : "font-medium text-[var(--ui-text-muted)] hover:text-[var(--ui-text-secondary)]",
      ].join(" ")}
    >
      <Icon
        className={[
          "size-[var(--cv-icon)] transition-transform duration-150 ease-out",
          input.active ? "" : "group-hover:-translate-y-px",
        ].join(" ")}
        variant={input.active ? "active" : "regular"}
      />
      <span className="whitespace-nowrap">{input.label}</span>
      <span
        className={[
          "absolute bottom-0 left-1/2 -translate-x-1/2 h-[var(--cv-size-progress-track)] rounded-full bg-[var(--ui-text-primary)] transition-all duration-200 ease-out",
          input.active ? "w-5 opacity-100" : "w-0 opacity-0",
        ].join(" ")}
      />
    </Link>
  )
}

function MobileNavLink(input: {
  href: string
  icon: ComponentType<{ className?: string; variant?: "regular" | "active" }>
  label: string
  active?: boolean
}) {
  const Icon = input.icon

  return (
    <Link
      href={input.href}
      className={[
        "group relative flex h-[var(--cv-control-lg)] min-w-[var(--cv-size-global-sidebar-min-w-compact)] flex-col items-center justify-center gap-1 px-2 text-platform-caption transition-colors duration-150",
        input.active
          ? "font-semibold text-[var(--ui-text-primary)]"
          : "font-medium text-[var(--ui-text-muted)] hover:text-[var(--ui-text-secondary)]",
      ].join(" ")}
    >
      <Icon
        className={[
          "size-[var(--cv-icon)] transition-transform duration-150 ease-out",
          input.active ? "" : "group-hover:-translate-y-px",
        ].join(" ")}
        variant={input.active ? "active" : "regular"}
      />
      <span className="whitespace-nowrap">{input.label}</span>
      <span
        className={[
          "absolute bottom-0 left-1/2 -translate-x-1/2 h-[var(--cv-size-progress-track)] rounded-full bg-[var(--ui-text-primary)] transition-all duration-200 ease-out",
          input.active ? "w-4 opacity-100" : "w-0 opacity-0",
        ].join(" ")}
      />
    </Link>
  )
}

function NotificationBadge({ value, compact = false }: { value: number; compact?: boolean }) {
  return (
    <span
      className={[
        "grid place-items-center rounded-full bg-[var(--codevalanche-red)] text-platform-caption font-semibold text-[var(--ui-strong-fg)]",
        compact ? "absolute right-0.5 top-0.5 h-4 min-w-4 px-1" : "h-5 min-w-5 px-2",
      ].join(" ")}
    >
      {value > 9 ? "9+" : value}
    </span>
  )
}

function SearchSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <p className="px-2 py-1 text-platform-caption font-semibold uppercase tracking-[var(--cv-tracking-brand-label)] text-[var(--ui-text-placeholder)]">
        {title}
      </p>
      <div className="space-y-1">{children}</div>
    </section>
  )
}

function SearchResultLink(input: {
  href: string
  icon: ComponentType<{ className?: string }>
  title: string
  detail: string
  onClick: () => void
}) {
  const Icon = input.icon

  return (
    <Link
      href={input.href}
      onClick={input.onClick}
      className="flex items-center gap-3 rounded-lg px-3 py-2 transition hover:bg-[var(--ui-bg-surface-hover)]"
    >
      <span className="grid size-[var(--cv-control-md)] shrink-0 place-items-center rounded-lg bg-[var(--ui-bg-surface-2)] text-[var(--ui-text-secondary)]">
        <Icon className="size-[var(--cv-icon)]" />
      </span>
      <span className="min-w-0">
        <span className="block truncate text-platform-label font-semibold text-[var(--ui-text-primary)]">{input.title}</span>
        <span className="block truncate text-platform-caption text-[var(--ui-text-muted)]">{input.detail}</span>
      </span>
    </Link>
  )
}

function EmptyResult() {
  return <p className="px-3 py-2 text-platform-caption text-[var(--ui-text-placeholder)]">{studioT(uiEmptyStateCopy.noMatches)}</p>
}

function NotificationsPanel(input: {
  className: string
  notifications: CodevalancheShellNotification[]
  unreadCount: number
  onMarkAsRead: (id: string) => void
  onMarkAllAsRead: () => void
  onClose: () => void
}) {
  return (
    <MenuSurface aria-label={studioT("studio.globalHeader.notifications")} onClose={input.onClose}><div
      className={`absolute z-50 w-[var(--cv-size-sidebar-mobile-width)] max-w-[var(--cv-size-sidebar-mobile-limit)] ${PLATFORM_SIDEBAR_PANEL_CLASS} ${input.className}`}
    >
      <div className="flex items-center justify-between border-b border-[var(--ui-border-subtle)] px-4 py-3">
        <span className="text-platform-body font-semibold text-[var(--ui-text-primary)]">{studioT("studio.globalHeader.notifications")}</span>
        {input.unreadCount > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={input.onMarkAllAsRead}
            className="h-auto px-0 py-0 text-platform-caption font-medium text-[var(--ui-text-muted)] hover:bg-transparent hover:text-[var(--ui-text-primary)]"
          >
            {studioT("studio.globalHeader.markAllRead")}
          </Button>
        ) : null}
      </div>
      <div className="max-h-[var(--cv-size-global-sidebar-max-h-compact)] overflow-y-auto p-2">
        {input.notifications.length === 0 ? (
          <div className="px-4 py-8 text-center text-platform-label text-[var(--ui-text-muted)]">{studioT(uiEmptyStateCopy.noNotifications)}</div>
        ) : (
          input.notifications.slice(0, 6).map((notification) => (
            <Link
              key={notification.id}
              href={notification.linkUrl || "/studio"}
              onClick={() => {
                input.onMarkAsRead(notification.id)
                input.onClose()
              }}
              className={[
                "flex gap-3 rounded-xl px-3 py-3 transition hover:bg-[var(--ui-bg-surface-hover)]",
                notification.isRead ? "" : "bg-[var(--codevalanche-red)]/[0.04]",
              ].join(" ")}
            >
              <span
                className={[
                  "mt-1 h-2 w-2 shrink-0 rounded-full",
                  notification.isRead ? "bg-[var(--codevalanche-neutral-200)]" : "bg-[var(--codevalanche-red)]",
                ].join(" ")}
              />
              <span className="min-w-0">
                <span className="block text-platform-label font-semibold text-[var(--ui-text-primary)]">
                  {notification.title}
                </span>
                <span className="mt-1 block line-clamp-2 text-platform-caption text-[var(--ui-text-muted)]">
                  {notification.message}
                </span>
              </span>
            </Link>
          ))
        )}
      </div>
    </div></MenuSurface>
  )
}

