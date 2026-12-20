"use client"

import { useRef, useState, type ComponentType } from "react"
import { Button } from "@/components/ui/button"
import { ShieldBan, ShieldCheck } from "@/components/ui/icons"
import {
  CODEVALANCHE_VOICE_MODEL_VARIANTS,
  createDefaultCodevalancheDesktopVoiceSettings,
  type CodevalancheVoiceStatusPayload,
} from "@/lib/desktop/voice/index.ts"
import type { CodevalancheComputerUseApplicationRule } from "@/lib/desktop/codevalancheDesktopComputerUseProtocol"
import {
  CODEVALANCHE_LOCAL_AI_MODEL_SETTINGS_AUTO,
  type CodevalancheLocalAiModelRuntimeSettingsEntry,
} from "@/lib/desktop/local-models/index.ts"
import type { CodevalancheSettingsTranslationKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { CodevalancheDesktopLocalAiFitBadge } from "../../settings/_components/CodevalancheDesktopLocalAiDiscoverPane"
import { CodevalancheDesktopLocalAiLibraryRow } from "../../settings/_components/CodevalancheDesktopLocalAiLibraryRow"
import {
  CodevalancheDesktopLocalAiModelSettings,
  CODEVALANCHE_LOCAL_AI_EMPTY_MODEL_DRAFT,
} from "../../settings/_components/CodevalancheDesktopLocalAiModelSettings"
import { CodevalancheBrowserConsentRows, CodevalancheBrowserGeneralRows } from "../../settings/_components/CodevalancheDesktopSettingsBrowserSection"
import { createDefaultCodevalancheDesktopBrowserSettings } from "@/lib/desktop/settings/index.ts"
import {
  CodevalancheComputerUseApplicationRuleSection,
  CodevalancheComputerUseCapabilities,
  CodevalancheComputerUseRemoveRuleDialog,
} from "../../settings/_components/CodevalancheDesktopSettingsComputerUseSection"
import { AddMcpDialog } from "../../settings/_components/CodevalancheDesktopSettingsPluginsAddMcpDialog"
import {
  CodevalancheSettingsPluginList,
  PluginDetailsDrawer,
  PluginsConfirmDialog,
} from "../../settings/_components/CodevalancheDesktopSettingsPluginsSection"
import {
  CodevalancheDictationPreferenceRows,
  CodevalancheVoiceEngineStatus,
  CodevalancheVoiceReplyPreferenceRows,
} from "../../settings/_components/CodevalancheDesktopSettingsVoiceSection"
import {
  buildCodevalancheDesktopPluginsRows,
  type CodevalancheDesktopPluginsCatalogEntryView,
  type CodevalancheDesktopPluginsRegistryEntryView,
  type CodevalancheDesktopPluginsRow,
  type CodevalancheDesktopPluginsTab,
} from "../../settings/_components/codevalancheDesktopPluginsSectionModel"
import { describeCodevalancheVoiceStatusLine } from "../../settings/_components/codevalancheDesktopSettingsVoiceSectionModel"
import { ProviderPeerConnectionList } from "../../settings/_components/ProviderSubscriptionShared"

type ToolsExample = {
  id: string
  title: () => string
  Preview: ComponentType
}

function example(id: string, title: CodevalancheSettingsTranslationKey, Preview: ComponentType): ToolsExample {
  return { id, title: () => settingsT(title), Preview }
}

function noop() {}

function ProviderAccountsExample() {
  const [visible, setVisible] = useState(true)
  return (
    <ProviderPeerConnectionList
      providerKey="vitrina-codex"
      busy={false}
      showAdd={false}
      canAdd={false}
      onAdd={noop}
      onAction={noop}
      connections={[
        {
          profileId: "default", alias: "Codex", method: "subscription", connected: true,
          planTier: "pro", windows: [], runtime: "Codex CLI", actions: [],
          modelVisibility: [{ id: "gpt-5.5", label: "GPT-5.5", visible }],
          onModelVisibilityToggle: (_, enabled) => setVisible(enabled),
        },
        {
          profileId: "additional", alias: "ChatGPT", method: "subscription", connected: false,
          disconnectedLabel: settingsT("settings.providers.notSignedIn"),
          planTier: null, windows: [], runtime: "Codex CLI", actions: [],
        },
      ]}
    />
  )
}

function LocalModelLibraryExample() {
  const [running, setRunning] = useState(true)
  return (
    <div className="divide-y divide-[var(--cv-border-subtle)] rounded-xl border border-[var(--cv-border-subtle)]">
      <CodevalancheDesktopLocalAiLibraryRow
        testId="vitrina-local-ai-runtime"
        name="Qwen3 8B"
        use={settingsT("settings.localModels.library.useCode")}
        size="4.9 GB"
        state={settingsT(running ? "settings.localModels.library.loaded" : "settings.localModels.library.ready")}
        tone={running ? "running" : "ready"}
        primary={{
          label: settingsT(running ? "settings.localModels.unload" : "settings.localModels.start"),
          emphasis: running ? "secondary" : "primary",
          pending: false,
          onClick: () => setRunning(previous => !previous),
        }}
        menu={[]}
      />
      <CodevalancheDesktopLocalAiLibraryRow
        testId="vitrina-local-ai-paused"
        name="Gemma 4 12B"
        use={settingsT("settings.localModels.library.useWriting")}
        size="7.6 GB"
        state={settingsT("settings.localModels.library.paused", { percent: 46 })}
        tone="attention"
        primary={null}
        menu={[]}
      />
    </div>
  )
}

function LocalModelFitExample() {
  return (
    <div className="flex flex-wrap gap-2">
      <CodevalancheDesktopLocalAiFitBadge verdict="fullGPUOffload" />
      <CodevalancheDesktopLocalAiFitBadge verdict="partialGPUOffload" />
      <CodevalancheDesktopLocalAiFitBadge verdict="fitWithoutGPU" />
      <CodevalancheDesktopLocalAiFitBadge verdict="willNotFit" />
    </div>
  )
}

const localModelEntry: CodevalancheLocalAiModelRuntimeSettingsEntry = {
  binding: { modelId: "preview:qwen3-8b", artifactSha256: "0".repeat(64) },
  label: "Qwen3 8B",
  tag: "qwen3:8b",
  settings: CODEVALANCHE_LOCAL_AI_MODEL_SETTINGS_AUTO,
  reason: null,
  plannedContextTokens: 32768,
  weightsBytes: 4_900_000_000,
  agentContextWarning: null,
  autoResponseTokenCap: 8192,
}

function LocalModelAdvancedExample() {
  const [draft, setDraft] = useState(CODEVALANCHE_LOCAL_AI_EMPTY_MODEL_DRAFT)
  return (
    <CodevalancheDesktopLocalAiModelSettings
      entries={[localModelEntry]}
      entry={localModelEntry}
      draft={draft}
      loadedTag={null}
      onSelect={noop}
      onDraftChange={setDraft}
    />
  )
}

function VoiceDictationExample() {
  const [settings, setSettings] = useState(createDefaultCodevalancheDesktopVoiceSettings)
  return <div className="space-y-4"><CodevalancheDictationPreferenceRows settings={settings} disabled={false}
    onChange={patch => setSettings(previous => ({ ...previous, ...patch }))} /></div>
}

function VoiceRepliesExample() {
  const [settings, setSettings] = useState(createDefaultCodevalancheDesktopVoiceSettings)
  return (
    <div className="divide-y divide-[var(--cv-border-subtle)] rounded-xl border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]">
      <CodevalancheVoiceReplyPreferenceRows settings={settings} disabled={false}
        onChange={patch => setSettings(previous => ({ ...previous, ...patch }))} />
    </div>
  )
}

function VoiceEngineExample() {
  const status: CodevalancheVoiceStatusPayload = {
    ok: true, available: false, engineLabel: null, engineKind: null, unavailableReason: null,
    variants: CODEVALANCHE_VOICE_MODEL_VARIANTS, installed: [], jobs: [], activeModelId: null, providerRouteAvailable: false,
  }
  const localEngineId = "whisper-large-v3-turbo-q5"
  return (
    <div className="space-y-2">
      <CodevalancheVoiceEngineStatus statusLine={describeCodevalancheVoiceStatusLine({
        route: "local", status: { ...status, available: true, engineKind: "local",
          selectedModelId: localEngineId, localEngineResidency: "installed-stopped",
          installed: [{ modelId: localEngineId, sizeBytes: 574_000_000, installedAt: "2026-11-26T12:00:00.000Z" }] },
      })} />
      <CodevalancheVoiceEngineStatus statusLine={describeCodevalancheVoiceStatusLine({
        route: "groq", status: { ...status, unavailableCode: "no-groq-key" },
      })} />
    </div>
  )
}

function readSamplePluginDescription(key: string) {
  return settingsT(key as CodevalancheSettingsTranslationKey)
}

const pluginDirectory: readonly CodevalancheDesktopPluginsCatalogEntryView[] = [
  {
    id: "figma", kind: "mcp", name: "Figma", descriptionKey: "settings.plugins.catalog.figma",
    iconId: "figma", sourceLabel: "Figma", sourceUrl: "", installKind: "mcp-http",
    installUrl: "https://figma.example.invalid/mcp", installCommand: null, availability: "available",
    matchedEntryIds: [], verifiedAt: "2026-11-26T12:00:00.000Z", sources: [],
  },
  {
    id: "github", kind: "mcp", name: "GitHub", descriptionKey: "settings.plugins.catalog.github",
    iconId: "github", sourceLabel: "GitHub", sourceUrl: "", installKind: "mcp-http",
    installUrl: "https://github.example.invalid/mcp", installCommand: null, availability: "available",
    matchedEntryIds: [], verifiedAt: "2026-11-26T12:00:00.000Z", sources: [],
  },
]

function pluginEntry(input: Pick<CodevalancheDesktopPluginsRegistryEntryView, "id" | "name" | "sourceLabel" | "mcp"> & {
  catalog?: CodevalancheDesktopPluginsCatalogEntryView
}): CodevalancheDesktopPluginsRegistryEntryView {
  const { catalog, ...data } = input
  return {
    ...data,
    kind: "mcp",
    description: "",
    origin: catalog ? "catalog" : "user",
    catalogId: catalog?.id ?? null,
    iconId: catalog?.iconId ?? "mcp",
    enabled: true,
    effectiveEnabled: true,
    workspaceOverride: null,
    harnessManaged: false,
    harnesses: ["codex"],
    pluginDir: null,
    builtinToolNames: [],
  }
}

function installedCatalogEntry(catalog: CodevalancheDesktopPluginsCatalogEntryView) {
  return pluginEntry({
    id: `preview-${catalog.id}`, name: catalog.name, catalog, sourceLabel: catalog.sourceLabel,
    mcp: { type: "http", url: catalog.installUrl!, headerNames: [] },
  })
}

function PluginRowsExample({ tab }: { tab: CodevalancheDesktopPluginsTab }) {
  const [entries, setEntries] = useState<readonly CodevalancheDesktopPluginsRegistryEntryView[]>(() =>
    tab === "plugins" ? [installedCatalogEntry(pluginDirectory[0]!)] : [])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [mcpAddError, setMcpAddError] = useState<string | null>(null)
  const nextMcpId = useRef(0)
  const rows = buildCodevalancheDesktopPluginsRows({
    snapshot: {
      ok: true, workspaceId: null, platform: "windows",
      registry: { entries, claudeMcpAuthority: false, imports: { claudeCode: null, codex: null } },
      catalog: tab === "mcps" ? [] : pluginDirectory.map(catalog => {
        const matchedEntryIds = entries.filter(entry => entry.catalogId === catalog.id).map(entry => entry.id)
        return { ...catalog, matchedEntryIds, availability: matchedEntryIds.length ? "installed" : catalog.availability }
      }),
    },
    tab, query: "", describeCatalog: readSamplePluginDescription,
  })
  const selected = [...rows.installed, ...rows.directory].find(row => row.rowId === selectedId)

  function toggle(row: CodevalancheDesktopPluginsRow, enabled: boolean) {
    setEntries(current => current.map(entry => entry.id === row.rowId ? { ...entry, enabled, effectiveEnabled: enabled } : entry))
  }

  function install(row: CodevalancheDesktopPluginsRow) {
    if (!row.catalog?.installUrl) return
    const entry = installedCatalogEntry(row.catalog)
    setEntries(current => current.some(item => item.id === entry.id) ? current : [...current, entry])
    if (selectedId === row.rowId) setSelectedId(entry.id)
  }

  const listProps = {
    onRefresh: noop, busyRowId: null, workspaceId: null,
    onSelect: (row: CodevalancheDesktopPluginsRow) => setSelectedId(row.rowId),
    onToggle: toggle, onInstall: install, canOpenSettings: () => false, onOpenSettings: noop,
  }
  return (
    <div className="space-y-4">
      {tab === "mcps" ? <Button type="button" size="sm" variant="outline" onClick={() => setAddOpen(true)}>
        {settingsT("settings.plugins.addDialog.title")}
      </Button> : null}
      <CodevalancheSettingsPluginList {...listProps} heading={settingsT("settings.plugins.installedHeading")}
        rows={rows.installed} emptyText={settingsT("settings.plugins.empty")} testId={`vitrina-${tab}-installed`} />
      {tab === "plugins" ? <CodevalancheSettingsPluginList {...listProps} heading={settingsT("settings.plugins.catalogHeading")}
        rows={rows.directory} emptyText={null} testId="vitrina-plugins-directory" /> : null}
      {selected ? (
        <PluginDetailsDrawer row={selected} workspaceId={null} busy={false}
          onClose={() => setSelectedId(null)}
          onToggle={enabled => toggle(selected, enabled)}
          onInstall={() => install(selected)}
          onRemove={() => setConfirmRemove(true)}
        />
      ) : null}
      <PluginsConfirmDialog open={confirmRemove && Boolean(selected)} onOpenChange={setConfirmRemove}
        title={settingsT("settings.plugins.confirmRemove.title", { name: selected?.name ?? "" })}
        paragraphs={[settingsT("settings.plugins.confirmRemove.body", { name: selected?.name ?? "" })]}
        confirmLabel={settingsT("settings.plugins.details.remove")}
        onConfirm={() => {
          setEntries(current => current.filter(entry => entry.id !== selected?.rowId))
          setConfirmRemove(false)
          setSelectedId(null)
        }}
        testId="vitrina-plugin-confirm-remove" confirmTestId="vitrina-plugin-remove" destructive
      />
      {tab === "mcps" ? <AddMcpDialog open={addOpen} error={mcpAddError} onOpenChange={open => {
          setAddOpen(open)
          if (!open) setMcpAddError(null)
        }}
        onSubmit={async definition => {
          if (entries.some(entry => entry.name.toLocaleLowerCase() === definition.name.toLocaleLowerCase())) {
            setMcpAddError(settingsT("settings.plugins.addDialog.nameTaken", { name: definition.name }))
            return false
          }
          const { transport } = definition
          const entry = pluginEntry({
            id: `preview-mcp-${++nextMcpId.current}`, name: definition.name, sourceLabel: settingsT("settings.plugins.kind.mcp"),
            mcp: transport.type === "http"
              ? { type: "http", url: transport.url, headerNames: Object.keys(transport.headers) }
              : { type: "stdio", command: transport.command, args: transport.args, envNames: Object.keys(transport.env) },
          })
          setEntries(current => [...current, entry])
          setAddOpen(false)
          return true
        }}
      /> : null}
    </div>
  )
}

function PluginCatalogExample() {
  return <PluginRowsExample tab="plugins" />
}

function McpExample() {
  return <PluginRowsExample tab="mcps" />
}

function BrowserGeneralExample() {
  const [settings, setSettings] = useState(createDefaultCodevalancheDesktopBrowserSettings)
  return <CodevalancheBrowserGeneralRows settings={settings} disabled={false}
    onChange={patch => setSettings(previous => ({ ...previous, ...patch }))} />
}

function BrowserConsentExample() {
  const [settings, setSettings] = useState(createDefaultCodevalancheDesktopBrowserSettings)
  return <CodevalancheBrowserConsentRows settings={settings} disabled={false}
    onChange={patch => setSettings(previous => ({ ...previous, ...patch }))} />
}

const computerUseRules: readonly CodevalancheComputerUseApplicationRule[] = [
  {
    grantId: "vitrina-notepad", identity: { canonicalId: "preview:notepad", digest: "sample-notepad" },
    displayName: "Notepad", controlTier: "full", decision: "allow", scope: "always",
    sessionId: null, approvedAtMs: 0, revokedAtMs: null,
  },
  {
    grantId: "vitrina-camera", identity: { canonicalId: "preview:camera", digest: "sample-camera" },
    displayName: "Camera", controlTier: "full", decision: "deny", scope: "always",
    sessionId: null, approvedAtMs: 0, revokedAtMs: null,
  },
]

function ComputerUseExample() {
  const [rules, setRules] = useState(computerUseRules)
  const [removing, setRemoving] = useState<CodevalancheComputerUseApplicationRule | null>(null)
  return (
    <div className="space-y-4">
      <CodevalancheComputerUseCapabilities capabilities={{
        platform: "windows", capture: true, accessibility: true, input: true, globalEscape: true,
        screenRecordingPermission: "not_required", accessibilityPermission: "not_required",
      }} />
      <CodevalancheComputerUseApplicationRuleSection
        title={settingsT("settings.computerUse.alwaysAllowedApps")} empty={settingsT("settings.computerUse.noneAlwaysAllowed")}
        icon={<ShieldCheck className="size-[var(--cv-icon)] text-[var(--cv-success)]" />}
        rules={rules.filter(rule => rule.decision === "allow")} disabled={false} onRemove={setRemoving} onRefresh={noop}
      />
      <CodevalancheComputerUseApplicationRuleSection
        title={settingsT("settings.computerUse.deniedApps")} empty={settingsT("settings.computerUse.noneDenied")}
        icon={<ShieldBan className="size-[var(--cv-icon)] text-[var(--cv-danger)]" />}
        rules={rules.filter(rule => rule.decision === "deny")} disabled={false} onRemove={setRemoving} onRefresh={noop}
      />
      <CodevalancheComputerUseRemoveRuleDialog rule={removing} open={removing !== null}
        onOpenChange={open => { if (!open) setRemoving(null) }}
        onConfirm={() => {
          setRules(current => current.filter(rule => rule.grantId !== removing?.grantId))
          setRemoving(null)
        }}
      />
    </div>
  )
}

export const settingsToolsExamples = {
  providers: [
    example("provider-accounts", "settings.aiConnections.group.accounts", ProviderAccountsExample),
    example("local-model-library", "settings.localModels.library.yourModels", LocalModelLibraryExample),
    example("local-model-fit", "settings.localModels.pane.discover", LocalModelFitExample),
    example("local-model-advanced", "settings.localModels.runtime.thisModelHeading", LocalModelAdvancedExample),
  ],
  voice: [
    example("voice-dictation", "settings.voice.speechToText", VoiceDictationExample),
    example("voice-replies", "settings.voice.spokenReplies", VoiceRepliesExample),
    example("voice-engine-status", "settings.voice.speechEngineOnThisComputer", VoiceEngineExample),
  ],
  plugins: [
    example("plugins-catalog", "settings.plugins.title", PluginCatalogExample),
    example("plugins-mcp", "settings.plugins.tabs.mcps", McpExample),
    example("browser-general", "settings.browser.title", BrowserGeneralExample),
    example("browser-consent", "settings.browser.permissionsTitle", BrowserConsentExample),
    example("computer-use", "settings.computerUse.title", ComputerUseExample),
  ],
} satisfies Record<"providers" | "voice" | "plugins", ToolsExample[]>
