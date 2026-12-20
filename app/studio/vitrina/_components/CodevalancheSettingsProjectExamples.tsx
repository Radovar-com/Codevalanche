"use client"

import { useState, type ComponentType } from "react"
import { translateCodevalancheStudio as t, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { ProjectSettingsNameRow } from "../../_components/project-settings/ProjectSettingsGeneralTab"
import { ProjectSettingsCoordinatorStopDialog, ProjectSettingsCoordinatorToggleRow } from "../../_components/project-settings/ProjectSettingsCoordinatorTab"
import { ProjectSettingsFolderRow } from "../../_components/project-settings/ProjectSettingsFoldersTab"
import { CodevalancheProjectMemoryInstructions } from "../../_components/CodevalancheStudioProjectsMemory"
import { CodevalancheStudioProjectUsageStats, CodevalancheStudioUsageRunningLine } from "../../_components/CodevalancheStudioProjectsUsage"
import type { ProjectSettingsCoordinatorState, ProjectSettingsTab } from "../../_components/project-settings/codevalancheStudioProjectSettingsWindowModel"

const PROJECT_NAME = "Codevalanche"
const ADDITIONAL_FOLDER = "D:/Codevalanche/docs/project-memory"

function ProjectNameExample() {
  const [name, setName] = useState(PROJECT_NAME)
  const [saved, setSaved] = useState(PROJECT_NAME)
  return <ProjectSettingsNameRow name={name} savedName={saved} saving={false} error={null}
    onChange={setName} onSave={() => { if (name.trim()) setSaved(name.trim()) }} />
}

function CoordinatorRowExample({ initial, working = false }: { initial: ProjectSettingsCoordinatorState; working?: boolean }) {
  const [state, setState] = useState(initial)
  const [starting, setStarting] = useState(false)
  const [dialog, setDialog] = useState(false)

  function onCheckedChange(checked: boolean) {
    if (!checked) { setDialog(true); return }
    setStarting(true)
    window.setTimeout(() => { setStarting(false); setState("on") }, 300)
  }

  return <>
    <ProjectSettingsCoordinatorToggleRow state={state} working={working} starting={starting} startFailed={false} onCheckedChange={onCheckedChange} />
    <ProjectSettingsCoordinatorStopDialog projectName={PROJECT_NAME} open={dialog} onOpenChange={setDialog} pending={false} failed={false}
      onConfirm={() => { setState("off"); setDialog(false) }} />
  </>
}

function CoordinatorExample() {
  return <>
    <CoordinatorRowExample initial="none" />
    <CoordinatorRowExample initial="on" working />
    <CoordinatorRowExample initial="off" />
  </>
}

function FolderExample() {
  const [hasFolder, setHasFolder] = useState(true)
  return <ul className="min-w-0">
    <ProjectSettingsFolderRow folder="D:/Codevalanche" principal />
    {hasFolder && <ProjectSettingsFolderRow folder={ADDITIONAL_FOLDER} onRemove={() => setHasFolder(false)} />}
  </ul>
}

function InstructionsExample() {
  const [text, setText] = useState("")
  const [saved, setSaved] = useState("")
  return <CodevalancheProjectMemoryInstructions value={text} maxChars={500} canSave={text !== saved}
    onChange={setText} onSave={() => setSaved(text)} />
}

function UsageStatsExample() {
  const { t, translator } = useCodevalancheStudioLocalization()
  const number = new Intl.NumberFormat(translator.formattingLocale)
  return <CodevalancheStudioProjectUsageStats stats={[
    [t("studio.projects.configuration.threads"), number.format(3)],
    [t("studio.projects.configuration.tokens"), number.format(12000)],
    [t("studio.projects.configuration.cacheHit"), t("studio.projects.resources.availability.unknown")],
  ]} />
}

function UsageRunningExample() {
  return <div className="space-y-2">
    <CodevalancheStudioUsageRunningLine running={1} counted />
    <CodevalancheStudioUsageRunningLine running={1} counted={false} />
  </div>
}

export const settingsProjectExamples = {
  general: [{ id: "project-name", title: () => t("studio.projectSettings.name"), Preview: ProjectNameExample }],
  coordinator: [{ id: "project-coordinator", title: () => t("studio.projectSettings.window.coordinatorLabel"), Preview: CoordinatorExample }],
  folders: [{ id: "project-folders", title: () => t("studio.projectSettings.window.foldersTitle"), Preview: FolderExample }],
  memory: [{ id: "project-instructions", title: () => t("studio.remaining.instructions"), Preview: InstructionsExample }],
  usage: [
    { id: "project-stats", title: () => t("studio.projects.usage.thisProject"), Preview: UsageStatsExample },
    { id: "project-running-usage", title: () => t("studio.projectSettings.window.tabUsage"), Preview: UsageRunningExample },
  ],
} satisfies Record<ProjectSettingsTab, readonly { id: string; title: () => string; Preview: ComponentType }[]>
