"use client"
import { Suspense, type ReactNode } from "react"
import { LoadingState } from "@/components/ui/screen-states"
import type { CodevalancheDesktopSettingsSection } from "@/app/studio/_components/codevalancheDesktopSettingsPanelModel"
import { CodevalancheSettingsSectionSkeleton } from "@/app/_components/CodevalancheLoadingSkeletons"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import {
  CodevalancheDesktopSettingsSectionActivityProvider,
} from "./codevalancheDesktopSettingsSectionActivity"

/**
 * The ghost a deferred settings tab shows while its chunk is still arriving.
 *
 * It used to be one centred line of text in a 160 px empty box. The box was
 * honest that something was happening and silent about WHAT, and the tab then
 * jumped from a centred word to a heading plus a column of rows. The section
 * skeleton keeps the same min-height and draws that shape instead, so the
 * arriving section replaces bones with content in place.
 *
 * The label is still the localized `Loading <section> settings` string — it is
 * now announced once, from the skeleton region, rather than rendered as the
 * only visible content.
 */
export function CodevalancheDesktopSettingsSectionLoading(input: { readonly label: string }) {
  return (
    <LoadingState label={settingsT("settings.navigation.loadingSection", { section: input.label })}><CodevalancheSettingsSectionSkeleton
      label={settingsT("settings.navigation.loadingSection", { section: input.label })}
      rows={3}
    /></LoadingState>
  )
}

export function CodevalancheDesktopDeferredSettingsSection(input: {
  readonly section: CodevalancheDesktopSettingsSection
  readonly label: string
  readonly active: boolean
  readonly mounted: boolean
  readonly children: ReactNode
}) {
  if (!input.mounted) return null
  return (
    <div
      id={`codevalanche-settings-panel-${input.section}`}
      data-settings-section={input.section}
      hidden={!input.active}
      inert={input.active ? undefined : true}
      aria-hidden={input.active ? undefined : true}
      aria-labelledby={`codevalanche-settings-tab-${input.section}`}
      tabIndex={input.active ? -1 : undefined}
    >
      {/*
        4D.1: the section stays mounted so its form state, expanded rows, scroll
        position and focus survive a tab switch — and it is told it is hidden so
        it can stop OBSERVING. Before this, every section ever visited kept its
        polls armed for the rest of the dialog's life, so the request rate grew
        with every visit.
      */}
      <CodevalancheDesktopSettingsSectionActivityProvider active={input.active}>
        <Suspense fallback={<CodevalancheDesktopSettingsSectionLoading label={input.label} />}>
          {input.children}
        </Suspense>
      </CodevalancheDesktopSettingsSectionActivityProvider>
    </div>
  )
}
