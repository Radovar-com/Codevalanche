"use client"

import { Button } from "@/components/ui/button"
import { openCodevalancheStorageDialog } from "@/lib/desktop/storage/codevalancheStorageClient"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"

/**
 * Settings > App Archive > Storage: one row above Disk cleanup that opens the
 * Storage dialog (the same one the low-disk warning opens).
 */
export function CodevalancheStorageSection() {
  return (
    <section className="min-w-0 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0" aria-label={settingsT("settings.storage.title")} data-testid="codevalanche-storage-settings-row">
      <div className="flex min-w-0 items-center justify-between gap-4">
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.storage.title")}</div>
          <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("settings.storage.rowDescription")}</p>
        </div>
        <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={openCodevalancheStorageDialog}>
          {settingsT("settings.storage.manage")}
        </Button>
      </div>
    </section>
  )
}
