import type { CodevalancheDesktopSettingsProviderRow } from "@/app/studio/_components/codevalancheDesktopSettingsPanelModel"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import { SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"

type UnsupportedSavedProvidersProps = {
  rows: readonly CodevalancheDesktopSettingsProviderRow[]
}

export function UnsupportedSavedProviders({ rows: savedRows }: UnsupportedSavedProvidersProps) {
  const rows = savedRows.filter((row) => row.isReadOnly === true)
  if (rows.length === 0) return null

  return (
    <section
      className={SETTINGS_GROUP_CLASS}
      aria-labelledby="settings-ai-unsupported-saved-providers-title"
      data-testid="settings-ai-unsupported-saved-providers"
    >
      {/* A title only (owner, 12 Oct 2026); each row already says "Off, read-only". */}
      <h3 id="settings-ai-unsupported-saved-providers-title" className={SETTINGS_GROUP_TITLE_CLASS + " text-platform-body-lg"}>
        {settingsT("settings.providers.savedUnsupportedProviders")}</h3>
      <div className="space-y-2">
        {rows.map((row) => (
          <article
            key={row.providerId}
            className="flex min-w-0 flex-wrap items-start gap-2 rounded-cv-panel border border-[color-mix(in_srgb,var(--cv-border-subtle)_80%,transparent)] bg-[var(--cv-surface)] px-4 py-3"
            data-testid={`settings-ai-unsupported-provider-${row.providerId}`}
          >
            <code className="min-w-0 basis-full break-all text-platform-body-lg text-[var(--cv-fg)] sm:flex-1 sm:basis-auto">
              {row.label}
            </code>
            <span className="min-w-0 break-words text-platform-body-lg text-[var(--cv-fg-muted)]">
              {settingsT("settings.providers.offReadOnly")}</span>
          </article>
        ))}
      </div>
    </section>
  )
}
