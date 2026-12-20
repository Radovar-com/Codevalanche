"use client"

import { createElement, type MouseEvent } from "react"
import { Cpu, KeyRound, LogIn } from "@/components/ui/icons"
import {
  buildCodevalancheChatModelEmptyStateRoutes,
  type CodevalancheChatModelEmptyStateRoute,
} from "./codevalancheChatModelEmptyState.ts"
import type { CodevalancheDesktopSettingsSection } from "./codevalancheDesktopSettingsPanelModel.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"

export function CodevalancheChatModelEmptyStateRoutes(input: {
  workspaceId?: string | null
  conversationId?: string | null
  onNavigate?: (section: CodevalancheDesktopSettingsSection) => void
}) {
  const routes = buildCodevalancheChatModelEmptyStateRoutes({
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
  })

  return createElement(
    "nav",
    { "aria-label": studioT("studio.composer.modelPicker.setupOptions"), className: "grid gap-1" },
    routes.map((route) =>
      createElement(
        "a",
        {
          key: route.id,
          href: route.href,
          "data-href": route.href,
          onClick: (event: MouseEvent<HTMLAnchorElement>) => {
            if (!input.onNavigate) return
            event.preventDefault()
            input.onNavigate(route.section)
          },
          className: "cv-interactive group flex min-w-0 items-start gap-2 rounded-[var(--cv-radius-control)] px-2 py-2 text-left ui-hover-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/30",
        },
        createElement(
          "span",
          {
            className: "cv-interactive mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--cv-surface-raised)] text-[var(--cv-fg-muted)] group-hover:text-[var(--codevalanche-neutral-800)]",
          },
          createRouteIcon(route),
        ),
        createElement(
          "span",
          { className: "min-w-0 flex-1" },
          createElement(
          "span",
          { className: "block truncate text-platform-caption font-semibold leading-[1.5] text-[var(--codevalanche-neutral-800)]" },
          studioT(route.labelKey),
        ),
        createElement(
          "span",
          { className: "mt-1 block text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]" },
          studioT(route.helperKey),
        ),
        ),
      ),
    ),
  )
}

function createRouteIcon(route: CodevalancheChatModelEmptyStateRoute) {
  if (route.id === "cloud-key") return createElement(KeyRound, { className: "size-[var(--cv-icon)]" })
  if (route.id === "claude" || route.id === "codex") return createElement(LogIn, { className: "size-[var(--cv-icon)]" })
  return createElement(Cpu, { className: "size-[var(--cv-icon)]" })
}
