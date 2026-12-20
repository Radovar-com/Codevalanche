import { CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS as hosts } from "@/lib/desktop/plugins/index.ts"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime.ts"
import { pluginAccessCopy } from "@/lib/localization/codevalanchePluginAccessCopy.ts"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import type { CodevalancheDesktopPluginsCatalogEntryView } from "./codevalancheDesktopPluginsSectionModel.ts"

export function PluginAccessPreview({ installedIn, installKind }: {
  installedIn: string | null
  installKind?: CodevalancheDesktopPluginsCatalogEntryView["installKind"]
}) {
  const { translator } = useCodevalancheLocalization()
  const copy = pluginAccessCopy(translator.locale)
  // Catalog aliases may match a different host. Only the registry describes
  // an installed plugin. Neither source supplies a pair of permission lists.
  const installed = installedIn !== null
  const destination = installKind === "claude-plugin" ? hosts["claude-code"] : installKind === "codex-plugin" ? hosts.codex : null
  const host = installed ? installedIn : destination

  return <section data-testid="plugin-access-preview" className="space-y-2 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] p-3 text-xs">
    <dl className="flex flex-wrap justify-between gap-x-3 gap-y-1">
      <dt className="text-[var(--cv-fg-secondary)]">{installed ? t("settings.plugins.details.harnesses") : copy.target}</dt>
      <dd className="font-medium text-[var(--cv-fg)]">{host || t("settings.navigation.unknown")}</dd>
    </dl>
    <p className="text-[var(--cv-fg-secondary)]">{installed ? copy.update : copy.notice}</p>
  </section>
}
