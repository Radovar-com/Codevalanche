import { readCodevalancheDesktopLocalAiReply } from "@/lib/ui/settings/codevalancheDesktopLocalAiReply.ts"
import { readLocalActionReceipt } from "@/lib/generated/contracts/local-action-view.ts"
import type { Dispatch, MutableRefObject, SetStateAction } from "react"
import type {
  CodevalancheDesktopLocalAiClientAction,
  CodevalancheDesktopLocalAiClientActionResult,
  CodevalancheDesktopLocalAiClientResponse,
  CodevalancheDesktopLocalAiImportedInstallationClient,
  CodevalancheDesktopLocalAiOrphanedModelDirectoryClient,
  CodevalancheDesktopLocalAiRuntimeClient,
} from "@/lib/ui/settings/codevalancheDesktopLocalAiSectionContracts"
import type {
  CodevalancheDesktopLocalAiRuntimeCatalogModel,
  CodevalancheDesktopLocalAiStatus,
} from "@/lib/desktop/local-models/index.ts"
import type { CodevalancheDesktopLocalAiRole } from "@/lib/desktop/codevalancheDesktopSettings"
import { CODEVALANCHE_LOCAL_MODEL_REMOVE_CONFIRMATION_TOKEN } from "@/lib/desktop/local-models/index.ts"
import {
  codevalancheDesktopLocalAiErrorInfo,
  createCodevalancheDesktopLocalAiErrorMessage,
  presentCodevalancheDesktopLocalAiError,
} from "../../../../lib/ui/settings/codevalancheDesktopLocalAiErrorPresentation.ts"
import { serializeCodevalancheLocalAiSettingsCommand } from "../../../../lib/desktop/local-models/index.ts"
import { describeCodevalancheSettingsMessagePlainly } from "./CodevalancheDesktopSettingsAtoms"
import type { CodevalancheDesktopLocalAiRuntimeSettingsClient } from "./CodevalancheDesktopLocalAiRuntimePane"
import {
  createCodevalancheLocalAiEngineInstallerModel,
  createCodevalancheLocalAiEngineModel,
} from "./CodevalancheDesktopLocalAiEngineControls"
import { formatCodevalancheDesktopLocalAiJobBytes } from "./codevalancheDesktopLocalAiRowRuntimeControls"
import { installCodevalancheDesktopLocalAiInferenceRuntime } from "./codevalancheDesktopLocalAiSectionHelpers"
import { scheduleQuietStateRead } from "../../../../lib/desktop/notifications/observeStateWithQuietFallback.ts"
import {
  createCodevalancheSettingsMessage,
  translateCodevalancheSettings as settingsT,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization"
import { postCodevalancheDesktopLocalAi } from "@/lib/desktop/local-models/index.ts"

const ENGINE_DEPENDENT_ACTIONS: readonly CodevalancheDesktopLocalAiClientAction[] =
  ["pull", "update", "resume", "retry", "remove"]

type RunLocalAiActionFn = (
  action: CodevalancheDesktopLocalAiClientAction,
  model: CodevalancheDesktopLocalAiRuntimeCatalogModel,
  role?: CodevalancheDesktopLocalAiRole,
  options?: { readonly quiet?: boolean; readonly confirmationToken?: string; readonly skipRuntimeGate?: boolean },
) => Promise<CodevalancheDesktopLocalAiClientActionResult>

export async function reclaimCodevalancheLocalAiOrphanedDirectory(input: {
  readonly directoryName: string
  readonly sizeBytes: number
  readonly storeRoot?: string
  readonly setReclaimingDirectories: Dispatch<SetStateAction<readonly string[]>>
  readonly setError: Dispatch<SetStateAction<CodevalancheSettingsMessage | null>>
  readonly setNotice: Dispatch<SetStateAction<CodevalancheSettingsMessage | null>>
  readonly setOrphanedModelDirectories: Dispatch<SetStateAction<readonly CodevalancheDesktopLocalAiOrphanedModelDirectoryClient[]>>
  readonly applyResponsePayload: (payload: CodevalancheDesktopLocalAiClientResponse) => void
}): Promise<void> {
  input.setReclaimingDirectories((current) =>
    current.includes(input.directoryName) ? current : [...current, input.directoryName])
  input.setError(null)
  try {
    const response = await postCodevalancheDesktopLocalAi({
      body: JSON.stringify({
        action: "reclaim_orphaned_model",
        directoryName: input.directoryName,
        ...(input.storeRoot ? { storeRoot: input.storeRoot } : {}),
        confirmationToken: CODEVALANCHE_LOCAL_MODEL_REMOVE_CONFIRMATION_TOKEN,
      }),
    })
    const payload = readCodevalancheDesktopLocalAiReply(await response.json().catch(() => null))
    input.applyResponsePayload(payload)
    if (!response.ok || payload.ok !== true) {
      input.setError(payload.error
        ? createCodevalancheDesktopLocalAiErrorMessage(payload)
        : createCodevalancheSettingsMessage("settings.localModels.couldNotReclaimThatFolder"))
      return
    }
    input.setOrphanedModelDirectories((current) =>
      current.filter((entry) => entry.directoryName !== input.directoryName))
    input.setNotice(createCodevalancheSettingsMessage("settings.localModels.reclaimedSizebytesOfDiskSpace", {
      sizeBytes: formatCodevalancheDesktopLocalAiJobBytes(input.sizeBytes),
    }))
  } catch (actionError) {
    input.setError(actionError instanceof Error
      ? createCodevalancheDesktopLocalAiErrorMessage(actionError)
      : createCodevalancheSettingsMessage("settings.localModels.couldNotReclaimThatFolder"))
  } finally {
    input.setReclaimingDirectories((current) => current.filter((name) => name !== input.directoryName))
  }
}

export async function removeCodevalancheLocalAiImportedInstallation(input: {
  readonly installation: CodevalancheDesktopLocalAiImportedInstallationClient
  readonly setPendingKeys: Dispatch<SetStateAction<readonly string[]>>
  readonly setError: Dispatch<SetStateAction<CodevalancheSettingsMessage | null>>
  readonly setNotice: Dispatch<SetStateAction<CodevalancheSettingsMessage | null>>
  readonly setImportedInstallations: Dispatch<SetStateAction<readonly CodevalancheDesktopLocalAiImportedInstallationClient[]>>
  readonly applyResponsePayload: (payload: CodevalancheDesktopLocalAiClientResponse) => void
  readonly loadLocalAiStatus: () => Promise<void>
}): Promise<{ readonly ok: boolean; readonly error?: string | null }> {
  const key = `remove:${input.installation.modelId}:`
  input.setPendingKeys((current) => current.includes(key) ? current : [...current, key])
  input.setError(null)
  try {
    const response = await postCodevalancheDesktopLocalAi({
      body: JSON.stringify({
        action: "remove",
        modelId: input.installation.modelId,
        confirmationToken: CODEVALANCHE_LOCAL_MODEL_REMOVE_CONFIRMATION_TOKEN,
      }),
    })
    const payload = readCodevalancheDesktopLocalAiReply(await response.json().catch(() => null))
    input.applyResponsePayload(payload)
    if (!response.ok || payload.ok !== true) {
      return {
        ok: false,
        error: describeCodevalancheSettingsMessagePlainly(payload.error
          ? createCodevalancheDesktopLocalAiErrorMessage(payload)
          : createCodevalancheSettingsMessage("settings.localModels.couldNotRemoveTheImportedModel")),
      }
    }
    input.setImportedInstallations((current) => current.filter((entry) => entry.tag !== input.installation.tag))
    input.setNotice(createCodevalancheSettingsMessage("settings.localModels.removed", { model: input.installation.label }))
    void input.loadLocalAiStatus()
    return { ok: true }
  } catch (actionError) {
    return {
      ok: false,
      error: describeCodevalancheSettingsMessagePlainly(actionError instanceof Error
        ? createCodevalancheDesktopLocalAiErrorMessage(actionError)
        : createCodevalancheSettingsMessage("settings.localModels.couldNotRemoveTheImportedModel")),
    }
  } finally {
    input.setPendingKeys((current) => current.filter((entry) => entry !== key))
  }
}

export async function runCodevalancheLocalAiImportedLifecycleAction(input: {
  readonly action: "start_model" | "stop_model"
  readonly installation: CodevalancheDesktopLocalAiImportedInstallationClient
  readonly setPendingKeys: Dispatch<SetStateAction<readonly string[]>>
  readonly setNotice: Dispatch<SetStateAction<CodevalancheSettingsMessage | null>>
  readonly setError: Dispatch<SetStateAction<CodevalancheSettingsMessage | null>>
  readonly applyResponsePayload: (payload: CodevalancheDesktopLocalAiClientResponse) => void
  readonly settleLifecycleAction: (action: string, response: { readonly status: number }) => void
  readonly reportActionFailure: (action: string, payload: unknown) => void
  readonly loadLocalAiStatus: () => Promise<void>
}): Promise<CodevalancheDesktopLocalAiClientActionResult> {
  const key = `${input.action}:${input.installation.modelId}:`
  input.setPendingKeys((current) => current.includes(key) ? current : [...current, key])
  input.setNotice(null)
  input.setError(null)
  try {
    const response = await postCodevalancheDesktopLocalAi({
      body: JSON.stringify({ action: input.action, modelId: input.installation.modelId }),
    })
    const payload = readCodevalancheDesktopLocalAiReply(await response.json().catch(() => null))
    input.applyResponsePayload(payload)
    input.settleLifecycleAction(input.action, response)
    if (!response.ok || payload.ok !== true) {
      const rawMessage = presentCodevalancheDesktopLocalAiError(payload)
      input.reportActionFailure(input.action, payload)
      return { ok: false, error: rawMessage, errorInfo: codevalancheDesktopLocalAiErrorInfo(payload) }
    }
    if (response.status !== 202) input.setNotice(createCodevalancheSettingsMessage("settings.localModels.actionCompleted"))
    await input.loadLocalAiStatus()
    return { ok: true }
  } catch (actionError) {
    const rawMessage = presentCodevalancheDesktopLocalAiError(actionError)
    input.setError(createCodevalancheDesktopLocalAiErrorMessage(actionError))
    return { ok: false, error: rawMessage, errorInfo: codevalancheDesktopLocalAiErrorInfo(actionError) }
  } finally {
    input.setPendingKeys((current) => current.filter((entry) => entry !== key))
  }
}

export async function runCodevalancheLocalAiRowAction(input: {
  readonly action: CodevalancheDesktopLocalAiClientAction
  readonly model: CodevalancheDesktopLocalAiRuntimeCatalogModel
  readonly role?: CodevalancheDesktopLocalAiRole
  readonly status: CodevalancheDesktopLocalAiStatus | null
  readonly setPreparingEngineModelIds: Dispatch<SetStateAction<readonly string[]>>
  readonly engineInstallPromiseRef: MutableRefObject<Promise<CodevalancheDesktopLocalAiClientActionResult> | null>
  readonly runLocalAiAction: RunLocalAiActionFn
}): Promise<CodevalancheDesktopLocalAiClientActionResult> {
  if (ENGINE_DEPENDENT_ACTIONS.includes(input.action) && input.status?.available !== true) {
    input.setPreparingEngineModelIds((current) =>
      current.includes(input.model.modelId) ? current : [...current, input.model.modelId])
    try {
      if (!input.engineInstallPromiseRef.current) {
        input.engineInstallPromiseRef.current = input.runLocalAiAction(
          "install_engine",
          createCodevalancheLocalAiEngineInstallerModel(),
          undefined,
          { quiet: true },
        )
      }
      const engineResult = await input.engineInstallPromiseRef.current
      if (!engineResult.ok) return engineResult
    } finally {
      input.engineInstallPromiseRef.current = null
      input.setPreparingEngineModelIds((current) => current.filter((id) => id !== input.model.modelId))
    }
  }
  return input.runLocalAiAction(input.action, input.model, input.role)
}

const CODEVALANCHE_LOCAL_AI_RUNTIME_INSTALL_STATUS_READ_MS = 5_000

export async function installCodevalancheLocalAiInferenceRuntimeAndRetry(input: {
  readonly model: CodevalancheDesktopLocalAiRuntimeCatalogModel | null
  readonly inferenceRuntimeInstallPromiseRef: MutableRefObject<Promise<CodevalancheDesktopLocalAiClientActionResult> | null>
  readonly setInstallingInferenceRuntime: Dispatch<SetStateAction<boolean>>
  readonly setError?: Dispatch<SetStateAction<CodevalancheSettingsMessage | null>>
  readonly loadLocalAiStatus?: (options?: { readonly background?: boolean }) => Promise<void>
  readonly runLocalAiAction: RunLocalAiActionFn
  readonly scheduleStatusRead?: typeof scheduleQuietStateRead
}): Promise<CodevalancheDesktopLocalAiClientActionResult> {
  if (input.inferenceRuntimeInstallPromiseRef.current) return input.inferenceRuntimeInstallPromiseRef.current
  const run = (async (): Promise<CodevalancheDesktopLocalAiClientActionResult> => {
    input.setInstallingInferenceRuntime(true)
    input.setError?.(null)
    // The engine has no progress event channel for this install, so the status is re-read on
    // the shared quiet fallback timer every 5 s, the cadence the downloads already use
    // (codevalancheDesktopLocalAiStatusResource.ts), until the install settles.
    const scheduleStatusRead = input.scheduleStatusRead ?? scheduleQuietStateRead
    let cancelStatusRead = (): void => {}
    const readStatusLater = () => {
      cancelStatusRead = scheduleStatusRead(() => {
        void input.loadLocalAiStatus?.({ background: true })
        readStatusLater()
      }, CODEVALANCHE_LOCAL_AI_RUNTIME_INSTALL_STATUS_READ_MS)
    }
    if (input.loadLocalAiStatus) readStatusLater()
    try {
      const installed = await installCodevalancheDesktopLocalAiInferenceRuntime({})
      if (!installed.ok) {
        const failurePayload = installed.errorCode ?? installed.error ?? "runtime_pack_offline"
        input.setError?.(createCodevalancheDesktopLocalAiErrorMessage(failurePayload))
        return {
          ok: false,
          ...(installed.error ? { error: installed.error } : {}),
          errorInfo: codevalancheDesktopLocalAiErrorInfo(failurePayload),
        }
      }
      const adopted = await input.runLocalAiAction(
        "refresh_inference_runtime",
        input.model ?? createCodevalancheLocalAiEngineInstallerModel(),
        undefined,
        { quiet: true },
      )
      if (!adopted.ok) return adopted
      if (!input.model) return adopted
      return input.runLocalAiAction("start_model", input.model, undefined, { skipRuntimeGate: true })
    } finally {
      cancelStatusRead()
      input.setInstallingInferenceRuntime(false)
      input.inferenceRuntimeInstallPromiseRef.current = null
    }
  })()
  input.inferenceRuntimeInstallPromiseRef.current = run
  return run
}

export async function confirmRemoveCodevalancheLocalAiEngine(input: {
  readonly setEngineRemovePending: Dispatch<SetStateAction<boolean>>
  readonly setEngineRemoveError: Dispatch<SetStateAction<CodevalancheSettingsMessage | null>>
  readonly setConfirmEngineRemoveOpen: Dispatch<SetStateAction<boolean>>
  readonly runLocalAiAction: RunLocalAiActionFn
}): Promise<void> {
  input.setEngineRemovePending(true)
  input.setEngineRemoveError(null)
  try {
    const result = await input.runLocalAiAction(
      "remove",
      createCodevalancheLocalAiEngineModel(),
      undefined,
      { confirmationToken: "CONFIRM_UNINSTALL_CODEVALANCHE_LOCAL_AI_ENGINE" },
    )
    if (result.ok === false) {
      input.setEngineRemoveError(result.error
        ? createCodevalancheDesktopLocalAiErrorMessage(result.error)
        : createCodevalancheSettingsMessage("settings.localModels.removeEngineFailed"))
      return
    }
    input.setConfirmEngineRemoveOpen(false)
  } finally {
    input.setEngineRemovePending(false)
  }
}

export async function revealCodevalancheLocalAiInstalledModel(input: {
  readonly modelId: string
  readonly setError: Dispatch<SetStateAction<CodevalancheSettingsMessage | null>>
}): Promise<void> {
  input.setError(null)
  try {
    const response = await postCodevalancheDesktopLocalAi({
      body: JSON.stringify({ action: "reveal_model", modelId: input.modelId }),
    })
    const payload = await readLocalActionReceipt(response)
    if (!payload.ok) {
      input.setError(createCodevalancheDesktopLocalAiErrorMessage(payload))
    }
  } catch (actionError) {
    input.setError(createCodevalancheDesktopLocalAiErrorMessage(actionError))
  }
}

export async function runCodevalancheLocalAiRuntimePaneAction(input: {
  readonly action: "stop_model" | "restart_engine" | "start_model"
  readonly modelId: string | null
  readonly replan: boolean
  readonly runtime: CodevalancheDesktopLocalAiRuntimeClient | null
  readonly setError: Dispatch<SetStateAction<CodevalancheSettingsMessage | null>>
  readonly applyResponsePayload: (payload: CodevalancheDesktopLocalAiClientResponse) => void
  readonly settleLifecycleAction: (action: string, response: { readonly status: number }) => void
  readonly reportActionFailure: (action: string, payload: unknown) => void
  readonly loadLocalAiStatus: () => Promise<void>
}): Promise<CodevalancheDesktopLocalAiClientActionResult> {
  const resolvedModelId = input.modelId ?? (input.runtime?.tag ? `creator-local:${input.runtime.tag}` : null)
  input.setError(null)
  try {
    const response = await postCodevalancheDesktopLocalAi({
      body: JSON.stringify({ action: input.action, ...(resolvedModelId ? { modelId: resolvedModelId } : {}), ...(input.replan ? { replan: true } : {}) }),
    })
    const payload = readCodevalancheDesktopLocalAiReply(await response.json().catch(() => null))
    input.applyResponsePayload(payload)
    input.settleLifecycleAction(input.action, response)
    if (!response.ok || payload.ok !== true) {
      const rawMessage = presentCodevalancheDesktopLocalAiError(payload)
      input.reportActionFailure(input.action, payload)
      return { ok: false, error: rawMessage, errorInfo: codevalancheDesktopLocalAiErrorInfo(payload) }
    }
    await input.loadLocalAiStatus()
    return {
      ok: true,
      message: input.replan && payload.runtime?.planInputsCurrent === false
        ? settingsT("settings.localModels.runtime.activeRunsKeptPlan")
        : payload.action?.message,
    }
  } catch (actionError) {
    const rawMessage = presentCodevalancheDesktopLocalAiError(actionError)
    input.setError(createCodevalancheDesktopLocalAiErrorMessage(actionError))
    return { ok: false, error: rawMessage, errorInfo: codevalancheDesktopLocalAiErrorInfo(actionError) }
  }
}

export async function saveCodevalancheLocalAiRuntimeSettingsAction(input: {
  readonly patch: Partial<CodevalancheDesktopLocalAiRuntimeSettingsClient>
  readonly applyResponsePayload: (payload: CodevalancheDesktopLocalAiClientResponse) => void
  readonly loadLocalAiStatus: () => Promise<void>
}): Promise<CodevalancheDesktopLocalAiClientActionResult> {
  try {
    const response = await postCodevalancheDesktopLocalAi({
      body: serializeCodevalancheLocalAiSettingsCommand(input.patch),
    })
    const payload = readCodevalancheDesktopLocalAiReply(await response.json().catch(() => null))
    input.applyResponsePayload(payload)
    if (!response.ok || payload.ok !== true) {
      const rawMessage = presentCodevalancheDesktopLocalAiError(payload)
      return { ok: false, error: rawMessage, errorInfo: codevalancheDesktopLocalAiErrorInfo(payload) }
    }
    void input.loadLocalAiStatus()
    return { ok: true, message: payload.action?.message }
  } catch (actionError) {
    return { ok: false, error: presentCodevalancheDesktopLocalAiError(actionError), errorInfo: codevalancheDesktopLocalAiErrorInfo(actionError) }
  }
}
