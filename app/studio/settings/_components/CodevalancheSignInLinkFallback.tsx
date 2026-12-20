"use client"

import { CopyButton } from "@/components/ui/copy-button"
import { Input } from "@/components/ui/input"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"

/**
 * Linux 1.1.85.2: a computer may have no browser the system can open, and
 * `xdg-open` then fails without the app being told. The Codex sign-in link is
 * therefore always shown on Linux, selectable and with a Copy button, so the
 * sign-in can be finished in any browser on this computer. Elsewhere nothing
 * is rendered and the behaviour is unchanged.
 */
export function CodevalancheSignInLinkFallback({ url, className }: { url: string | null; className?: string }) {
  if (!url || readCodevalancheDesktopModeFromGlobal().platform !== "linux") return null
  return (
    <div className={"min-w-0 space-y-1 " + (className ?? "")} data-testid="codevalanche-sign-in-link-fallback">
      <p className="text-platform-caption text-[var(--cv-fg-secondary)]">{t("settings.cli.signInLinkFallback")}</p>
      <div className="flex min-w-0 items-center gap-2">
        <Input
          readOnly
          value={url}
          aria-label={t("settings.cli.signInLinkFallback")}
          data-testid="codevalanche-sign-in-link"
          onFocus={(event) => event.currentTarget.select()}
          className="min-w-0 flex-1 font-mono"
        />
        <CopyButton value={url} label={t("common.copy")} copiedLabel={t("settings.cli.signInLinkCopied")} />
      </div>
    </div>
  )
}
