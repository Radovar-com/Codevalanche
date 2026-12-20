"use client"

import type { Dispatch, SetStateAction } from "react"
import { FileUp, Trash2 } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Input } from "@/components/ui/input"
import { BusyIndicator, InlineError } from "@/components/ui/screen-states"
import type {
  CodevalancheDesktopLocalAiClientActionResult,
  CodevalancheDesktopLocalAiHardwareClient,
  CodevalancheDesktopLocalAiInferenceRuntimeClient,
  CodevalancheDesktopLocalAiLegacyStoreClient,
  CodevalancheDesktopLocalAiOrphanedModelDirectoryClient,
  CodevalancheDesktopLocalAiRuntimeClient,
  CodevalancheDesktopLocalAiRuntimePaneHardwareShim,
  CodevalancheDesktopLocalAiRuntimePaneStatusShim,
  CodevalancheDesktopLocalAiStoreUsageClient,
} from "@/lib/ui/settings/codevalancheDesktopLocalAiSectionContracts"
import type {
  CodevalancheDesktopLocalAiRuntimeCatalogModel,
  CodevalancheDesktopLocalAiStatus,
} from "@/lib/desktop/local-models/index.ts"
import type { CodevalancheLocalAiModelRuntimeSettingsEntry } from "../../../../lib/desktop/local-models/index.ts"
import {
  CodevalancheDesktopLocalAiRuntimePane,
  type CodevalancheDesktopLocalAiRuntimeSettingsClient,
} from "./CodevalancheDesktopLocalAiRuntimePane"
import { CodevalancheLocalAiChoiceSelect, CodevalancheLocalAiSettingsGroup, CodevalancheLocalAiSettingsRow } from "./CodevalancheDesktopLocalAiSettingsRows"
import { formatCodevalancheLocalModelDisplayName } from "@/lib/desktop/local-models/index.ts"
import { formatCodevalancheDesktopLocalAiJobBytes } from "./codevalancheDesktopLocalAiRowRuntimeControls"
import {
  translateCodevalancheSettings as settingsT,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization"

export function CodevalancheDesktopLocalAiAdvancedView(input: {
  readonly status: CodevalancheDesktopLocalAiStatus | null
  readonly runtime: CodevalancheDesktopLocalAiRuntimeClient | null
  readonly hardware: CodevalancheDesktopLocalAiHardwareClient | null
  readonly inferenceRuntime: CodevalancheDesktopLocalAiInferenceRuntimeClient | null
  readonly runtimeSettings: CodevalancheDesktopLocalAiRuntimeSettingsClient | null
  readonly modelRuntimeSettings: readonly CodevalancheLocalAiModelRuntimeSettingsEntry[]
  readonly installedModels: readonly CodevalancheDesktopLocalAiRuntimeCatalogModel[]
  readonly effectiveAppDefaultModelId: string | null
  readonly missingDefaultModelLabel: string | null
  readonly storeUsage: CodevalancheDesktopLocalAiStoreUsageClient | null
  readonly installedBytes: number
  readonly legacyStores: readonly CodevalancheDesktopLocalAiLegacyStoreClient[]
  readonly orphanedModelDirectories: readonly CodevalancheDesktopLocalAiOrphanedModelDirectoryClient[]
  readonly reclaimingDirectories: readonly string[]
  readonly importSourcePath: string
  readonly setImportSourcePath: Dispatch<SetStateAction<string>>
  readonly importLabel: string
  readonly setImportLabel: Dispatch<SetStateAction<string>>
  readonly importPending: boolean
  readonly importError: CodevalancheSettingsMessage | null
  readonly setImportError: Dispatch<SetStateAction<CodevalancheSettingsMessage | null>>
  readonly confirmEngineRemoveOpen: boolean
  readonly setConfirmEngineRemoveOpen: Dispatch<SetStateAction<boolean>>
  readonly engineRemovePending: boolean
  readonly engineRemoveError: CodevalancheSettingsMessage | null
  readonly setEngineRemoveError: Dispatch<SetStateAction<CodevalancheSettingsMessage | null>>
  readonly onSelectDefaultModel: (model: CodevalancheDesktopLocalAiRuntimeCatalogModel) => void
  readonly onRunRuntimePaneAction: (action: "stop_model" | "restart_engine" | "start_model", modelId: string | null, replan?: boolean) => Promise<CodevalancheDesktopLocalAiClientActionResult>
  readonly onSaveRuntimeSettings: (patch: Partial<CodevalancheDesktopLocalAiRuntimeSettingsClient>) => Promise<CodevalancheDesktopLocalAiClientActionResult>
  readonly onReclaimOrphanedDirectory: (directoryName: string, sizeBytes: number, storeRoot?: string) => Promise<void>
  readonly onRunImportModel: () => Promise<void>
  readonly onConfirmRemoveEngine: () => Promise<void>
}) {
  return (
    <>
      {input.installedModels.length > 0 || input.missingDefaultModelLabel ? (
        <CodevalancheLocalAiSettingsGroup testId="local-ai-default-for-new-conversations">
          <CodevalancheLocalAiSettingsRow
            label={settingsT("settings.localModels.library.defaultModel")}
            hint={input.missingDefaultModelLabel
              ? settingsT("settings.localModels.defaultModelNotInstalled", { model: input.missingDefaultModelLabel })
              : settingsT("settings.localModels.library.defaultModelBody")}
          >
            {input.installedModels.length > 0 ? (
              <CodevalancheLocalAiChoiceSelect
                value={input.installedModels.some((model) => model.modelId === input.effectiveAppDefaultModelId) ? input.effectiveAppDefaultModelId ?? "" : ""}
                placeholder={settingsT("settings.localModels.library.defaultModel")}
                ariaLabel={settingsT("settings.localModels.library.defaultModel")}
                testId="local-ai-default-model-select"
                options={input.installedModels.map((model) => ({ value: model.modelId, label: formatCodevalancheLocalModelDisplayName(model.label) }))}
                onValueChange={(value) => {
                  const model = input.installedModels.find((entry) => entry.modelId === value)
                  if (!model || model.modelId === input.effectiveAppDefaultModelId) return
                  input.onSelectDefaultModel(model)
                }}
              />
            ) : null}
          </CodevalancheLocalAiSettingsRow>
        </CodevalancheLocalAiSettingsGroup>
      ) : null}
      <CodevalancheDesktopLocalAiRuntimePane
        runtime={input.runtime}
        status={input.status as unknown as CodevalancheDesktopLocalAiRuntimePaneStatusShim}
        hardware={input.hardware as CodevalancheDesktopLocalAiRuntimePaneHardwareShim}
        inferenceRuntime={input.inferenceRuntime}
        runtimeSettings={input.runtimeSettings}
        modelRuntimeSettings={input.modelRuntimeSettings}
        onRunAction={input.onRunRuntimePaneAction}
        onSaveRuntimeSettings={input.onSaveRuntimeSettings}
      />
      <CodevalancheLocalAiSettingsGroup title={settingsT("settings.localModels.library.storage")} testId="local-ai-storage-group">
        <CodevalancheLocalAiSettingsRow
          label={input.storeUsage?.exists
            ? settingsT("settings.localModels.modelsDiskUse", { size: formatCodevalancheDesktopLocalAiJobBytes(input.storeUsage.totalBytes) })
            : settingsT("settings.localModels.modelsDiskUse", { size: formatCodevalancheDesktopLocalAiJobBytes(input.installedBytes) })}
          hint={input.storeUsage?.exists
            ? settingsT("settings.localModels.diskUseBreakdown", {
              models: formatCodevalancheDesktopLocalAiJobBytes(input.storeUsage.installedArtifactBytes + input.storeUsage.importedBlobBytes),
              partial: formatCodevalancheDesktopLocalAiJobBytes(input.storeUsage.stagingBytes),
              unclaimed: formatCodevalancheDesktopLocalAiJobBytes(input.storeUsage.orphanBytes),
            })
            : null}
        />
        {input.legacyStores.map((store) => (
          <CodevalancheLocalAiSettingsRow
            key={store.root}
            testId="local-ai-legacy-stores"
            label={settingsT("settings.localModels.previousStorageTitle")}
            hint={<>
              <span className="block break-all font-mono">{store.root} · {formatCodevalancheDesktopLocalAiJobBytes(store.usage.totalBytes)}</span>
              {(store.reclaimableBytes ?? 0) > 0 ? settingsT("settings.localModels.previousStorageReclaimable", {
                size: formatCodevalancheDesktopLocalAiJobBytes(store.reclaimableBytes ?? 0),
                count: String(store.reclaimable?.length ?? 0),
              }) : settingsT("settings.localModels.previousStorageBody")}
            </>}
          >
            {(store.reclaimableBytes ?? 0) > 0 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-busy={input.reclaimingDirectories.includes(store.directoryName) || undefined}
                onClick={() => {
                  if (input.reclaimingDirectories.includes(store.directoryName)) return
                  void input.onReclaimOrphanedDirectory(store.directoryName, store.reclaimableBytes ?? 0, store.root)
                }}
                data-testid="local-ai-reclaim-legacy-store"
              >
                {input.reclaimingDirectories.includes(store.directoryName) ? <BusyIndicator decorative /> : null}
                {settingsT("settings.localModels.reclaimSpace")}
              </Button>
            ) : null}
          </CodevalancheLocalAiSettingsRow>
        ))}
        {input.orphanedModelDirectories.map((orphan) => {
          const isReclaiming = input.reclaimingDirectories.includes(orphan.directoryName)
          return (
            <CodevalancheLocalAiSettingsRow
              key={orphan.directoryName}
              label={orphan.directoryName}
              hint={`${settingsT("settings.localModels.unclaimedDownloads")} · ${formatCodevalancheDesktopLocalAiJobBytes(orphan.sizeBytes)}`}
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-busy={isReclaiming || undefined}
                onClick={() => {
                  if (!isReclaiming) void input.onReclaimOrphanedDirectory(orphan.directoryName, orphan.sizeBytes)
                }}
                data-testid={`local-ai-reclaim-${orphan.directoryName}`}
              >
                {isReclaiming ? <BusyIndicator decorative /> : <Trash2 className="size-[var(--cv-icon)]" aria-hidden />}
                {isReclaiming ? settingsT("settings.common.removing") : settingsT("common.remove")}
              </Button>
            </CodevalancheLocalAiSettingsRow>
          )
        })}
      </CodevalancheLocalAiSettingsGroup>
      <CodevalancheLocalAiSettingsGroup title={settingsT("settings.localModels.importAModel")} testId="local-ai-import">
        <div className="space-y-2 px-4 py-3">
          <p className="m-0 text-platform-caption text-[var(--cv-fg-muted)]">
            {settingsT("settings.localModels.registerAGgufModelFileThatIsAlready")}</p>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Input
              variant="strong"
              value={input.importSourcePath}
              onChange={(event) => { input.setImportSourcePath(event.target.value); input.setImportError(null) }}
              placeholder="C:\models\my-model.gguf"
              spellCheck={false}
              readOnly={input.importPending}
              aria-label={settingsT("settings.localModels.pathToAGgufModelFile")}
              data-testid="local-ai-import-path"
              className="h-[var(--cv-control-md)] min-w-0 flex-1 basis-64 text-platform-caption font-medium"
            />
            <Input
              variant="strong"
              value={input.importLabel}
              onChange={(event) => input.setImportLabel(event.target.value)}
              placeholder={settingsT("settings.localModels.labelOptional")}
              spellCheck={false}
              readOnly={input.importPending}
              aria-label={settingsT("settings.localModels.labelForTheImportedModel")}
              data-testid="local-ai-import-label"
              className="h-[var(--cv-control-md)] w-[calc(var(--cv-u)*176)] text-platform-caption font-medium"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-busy={input.importPending || undefined}
              onClick={() => {
                if (!input.importPending) void input.onRunImportModel()
              }}
              data-testid="local-ai-import-submit"
            >
              {input.importPending ? <BusyIndicator decorative /> : <FileUp className="size-[var(--cv-icon)]" aria-hidden />}
              {input.importPending ? settingsT("settings.common.importing") : settingsT("common.import")}
            </Button>
          </div>
          {input.importError ? (
            <div ref={(node) => node?.scrollIntoView({ block: "nearest" })}>
              <InlineError testId="local-ai-import-error">{translateCodevalancheSettingsMessage(input.importError)}</InlineError>
            </div>
          ) : null}
        </div>
      </CodevalancheLocalAiSettingsGroup>
      {input.status?.available ? (
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              input.setEngineRemoveError(null)
              input.setConfirmEngineRemoveOpen(true)
            }}
          >
            <Trash2 className="size-[var(--cv-icon)]" aria-hidden />
            {settingsT("settings.localModels.uninstallLocalAiEngine")}</Button>
          <ConfirmDialog
            open={input.confirmEngineRemoveOpen}
            onOpenChange={(open) => {
              if (!open) input.setEngineRemoveError(null)
              input.setConfirmEngineRemoveOpen(open)
            }}
            title={settingsT("settings.localModels.confirmRemoveEngineTitle")}
            objectName="Codevalanche Local AI Engine"
            description={settingsT("settings.localModels.confirmRemoveEngineDescription")}
            confirmLabel={settingsT("common.remove")}
            pendingLabel={settingsT("settings.common.removing")}
            isPending={input.engineRemovePending}
            error={input.engineRemoveError ? translateCodevalancheSettingsMessage(input.engineRemoveError) : null}
            onConfirm={() => {
              void input.onConfirmRemoveEngine()
            }}
            testId="local-ai-remove-engine-confirm"
          />
        </div>
      ) : null}
    </>
  )
}
