"use client"

import type { ReactNode } from "react"

import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

import { CodevalancheStudioPaneHeader, CodevalancheStudioPaneTabs, CodevalancheStudioPaneTitle } from "./CodevalancheStudioPaneChrome"

export function CodevalancheStudioFilesPaneHeader(input: {
  name: string
  controls: ReactNode
  paths: readonly string[]
  activePath: string | null
  dirty: boolean
  onSelect: (path: string) => void
  onClose: (path: string) => void
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const tabs = input.paths.map(path => ({
    id: path,
    label: path.split("/").pop() || path,
    title: path,
    marked: path === input.activePath && input.dirty,
  }))

  return <CodevalancheStudioPaneHeader controls={input.controls}>
    {tabs.length ? <CodevalancheStudioPaneTabs
      testId="codevalanche-pane-files-tabs"
      ariaLabel={studioT("studio.panes.files.tabs")}
      tabs={tabs}
      activeId={input.activePath}
      onSelect={input.onSelect}
      onClose={input.onClose}
    /> : <CodevalancheStudioPaneTitle>{input.name}</CodevalancheStudioPaneTitle>}
  </CodevalancheStudioPaneHeader>
}
