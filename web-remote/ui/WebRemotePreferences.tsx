import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { CodevalancheDesktopSettingsLanguageSection } from '../../app/studio/settings/_components/CodevalancheDesktopSettingsLanguageSection'
import { CodevalancheAppearanceSettingsPanel } from '../../app/studio/settings/_components/CodevalancheAppearanceSettingsPanel'
import { useCodevalancheLocalization } from '../../lib/localization/codevalancheLocalizationRuntime'
import { SETTINGS_PAGE_CLASS } from '../../lib/ui/settings-layout-styles'
import type { CodevalancheDesktopLocalizationSettings } from '../../lib/desktop/localization/codevalancheDesktopLocalizationSettings'

/** The same Settings sections the EXE renders, with browser-local callbacks. */
export function WebRemotePreferences({ open, close, settings, onChange }: { open: boolean; close(): void; settings: CodevalancheDesktopLocalizationSettings; onChange(settings:CodevalancheDesktopLocalizationSettings):void }) {
  const { translator } = useCodevalancheLocalization()
  return <Dialog open={open} onOpenChange={value => { if (!value) close() }}>
    <DialogContent closeLabel={translator.t('common.close')} aria-describedby={undefined} className="max-h-[90dvh] overflow-auto">
      <DialogHeader><DialogTitle>{translator.t('settings.dialog.settings')}</DialogTitle></DialogHeader>
      <div className={SETTINGS_PAGE_CLASS}>
        <CodevalancheDesktopSettingsLanguageSection settings={settings} isSaving={false} canSave onChange={onChange} />
        <CodevalancheAppearanceSettingsPanel platform="browser" />
      </div>
    </DialogContent>
  </Dialog>
}
