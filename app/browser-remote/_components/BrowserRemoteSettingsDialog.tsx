"use client"

import { useEffect, useState, type ComponentProps, type ReactNode, type RefObject } from "react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { CodevalancheDesktopSettingsPanel, type CodevalancheDesktopSettingsSection } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPanel"
import { BrowserRemoteGeneralSettings, type BrowserRemoteViewerPreferences } from "./BrowserRemoteGeneralSettings"
import { resolveCodevalancheSettingsSection, type BrowserRemoteSettingsPolicy } from "@/lib/browser-remote/browserRemoteSettingsPolicy"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"

type PanelProps = ComponentProps<typeof CodevalancheDesktopSettingsPanel>

/** Host reads/writes arrive through the entry adapter. Opening this dialog performs no local PC reads. */
export function BrowserRemoteSettingsDialog(input: {
  open: boolean
  onOpenChange: (open: boolean) => void
  returnFocusRef: RefObject<HTMLElement | null>
  initialSection: CodevalancheDesktopSettingsSection
  policy: BrowserRemoteSettingsPolicy
  viewer: BrowserRemoteViewerPreferences
  pcName: string | null
  composerCapabilities?: { nativeSteering: boolean; safeQuestionResume: boolean }
  modelPreferences?: ReactNode
  panelProps: Omit<PanelProps, "activeSection" | "onSectionChange" | "onClose" | "sectionPolicy" | "browserGeneralContent">
}) {
  const [requestedSection, setRequestedSection] = useState(input.initialSection)
  useEffect(() => {
    if (input.open) setRequestedSection(input.initialSection)
  }, [input.open, input.initialSection])
  const section = resolveCodevalancheSettingsSection(requestedSection, input.policy)
  return <Dialog open={input.open} onOpenChange={input.onOpenChange}>
    <DialogContent closeLabel={settingsT("common.close")} showCloseButton={false} aria-describedby={undefined}
      onCloseAutoFocus={event => {
        const target = input.returnFocusRef.current
        if (!target?.isConnected) return
        event.preventDefault()
        target.focus()
      }} className="flex h-[var(--cv-size-browser-remote-settings-dialog-h)] w-[var(--cv-size-browser-remote-settings-dialog-w)] min-h-0 max-w-none flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-none">
      <DialogTitle className="sr-only">{settingsT("settings.dialog.settings")}</DialogTitle>
      {input.open ? <CodevalancheDesktopSettingsPanel {...input.panelProps} activeSection={section}
        sectionPolicy={input.policy} onSectionChange={setRequestedSection} onClose={() => input.onOpenChange(false)}
        browserGeneralContent={<BrowserRemoteGeneralSettings policy={input.policy} viewer={input.viewer} pcName={input.pcName}
          composer={input.panelProps.result?.ok ? input.panelProps.result.settings.composer ?? null : null}
          composerCapabilities={input.composerCapabilities} pcWritable={input.panelProps.result?.ok === true && input.panelProps.result.writable}
          pcSaving={input.panelProps.isSaving} pcError={input.panelProps.error} onComposerChange={input.panelProps.onComposerChange}
          modelPreferences={input.modelPreferences} />} /> : null}
    </DialogContent>
  </Dialog>
}
