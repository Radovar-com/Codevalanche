"use client"

import { useEffect, useRef, useState } from "react"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { StudioContainerError } from "./studioContainerErrors.ts"
import type { CodevalancheNativePermission } from "@/lib/ai/codevalancheNativePermission"
import { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID, revalidateCodevalancheNativePermission } from "@/lib/ai/codevalancheNativePermission"
import type { CodevalancheDesktopRuntimeInventory } from "@/lib/desktop/codevalancheDesktopRuntimeInventory"
import { scheduleCodevalancheDesktopRuntimeInventoryAfterFirstPaint, warmCodevalancheDesktopRuntimeInventory } from "@/lib/desktop/codevalancheDesktopRuntimeInventoryClient"
import { runAfterCodevalancheStudioBootAdmission } from "@/lib/ui/codevalancheStudioBackgroundReads"
import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { useCodevalancheStudioFirstSurfaceReadiness } from "@/app/studio/_components/boot/CodevalancheStudioFirstSurfaceReadiness.tsx"
import { readCodevalancheStudioRememberedHarnessModeId, resolveCodevalancheStudioBootPermissionBinding } from "../codevalancheStudioNativePermissionModel.ts"
import type { CodevalancheChatModelOption } from "../codevalancheStudioModelPickerCatalog.ts"
import type { CodevalancheRunModelChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { useAgentChatNativePermissionCatalog } from "./useAgentChatNativePermissionCatalog.ts"
import { useConversationPermissionSave } from "./agentChatPermissionSave.ts"
import { useAgentChatNativePermissionAdmission } from "./useAgentChatNativePermissionAdmission.ts"
import { adoptAgentChatNativePermissionSessionSelections,
  recordAgentChatNativePermissionPick, releaseAgentChatNativePermissionDraftSelections,
  type AgentChatNativePermissionSessionSelections } from "./agentChatNativePermissionSessionSelections.ts"
import { readStoredAppNativePermissionPreference, readStoredWorkspaceNativePermissionPreference,
  resolveWorkspaceNativePermissionPreference, resolveWorkspaceNativePermissionPreferredProfileId,
  selectConversationScopedNativePermissionSelection, selectWorkspaceNativePermissionSelections, writeStoredAppNativePermissionPreference,
  writeStoredWorkspaceNativePermissionPreference, type StudioComposerDraftStorageSubject, type StudioChatWorkspaceNativePermissionStoredPreference } from "./studioComposerDraftStorage"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

type NativePermissionInput = {
  selectedWorkspace: { id: string; rootDir: string }
  composerDraftStorageSubject: StudioComposerDraftStorageSubject
  conversationId: string
  conversation: { modelId?: string | null; permissionMode?: string | null; projectlessTask?: boolean | null } | null
  workspaceModelPreference: { modelId?: string | null } | null
}
type DiscoveryPorts = {
  input: NativePermissionInput
  selectedChatModelId: string | null
  selectedHarnessId: string | null
  selectedChatModelConnectionId: string | null
  selectedRunModelChoice?: CodevalancheRunModelChoice
  /** N29, 13 Oct: the account-adjusted list the selection resolves against. */
  chatModelOptions: readonly CodevalancheChatModelOption[]
  modelAuthorityEpoch: string
  modelAuthorityIdentity: string
}

/** Owns permission catalog discovery and the cached installed-harness inventory. */
export function useAgentChatNativePermissionDiscovery(ports: DiscoveryPorts) {
  const { input, selectedChatModelId, selectedHarnessId, selectedChatModelConnectionId, chatModelOptions,
    modelAuthorityEpoch, modelAuthorityIdentity } = ports
  const bootPermissionBinding = resolveCodevalancheStudioBootPermissionBinding({
    liveModelId: selectedChatModelId,
    liveHarnessId: selectedHarnessId,
    liveConnectionId: selectedChatModelConnectionId,
    durableModelId: input.conversation?.modelId?.trim()
      || input.workspaceModelPreference?.modelId?.trim()
      || null,
    listedModels: chatModelOptions,
  })
  const codevalancheFirstSurface = useCodevalancheStudioFirstSurfaceReadiness()
  const permissionDiscovery = useAgentChatNativePermissionCatalog({
    identityAdmitted: codevalancheFirstSurface.identityAdmitted,
    scope: {
      tenantId: input.composerDraftStorageSubject.tenantId, userId: input.composerDraftStorageSubject.userId,
      workspaceId: input.selectedWorkspace.id, workspaceRoot: input.selectedWorkspace.rootDir,
      ...(ports.selectedRunModelChoice ? { modelChoice: ports.selectedRunModelChoice,
        ...("kind" in ports.selectedRunModelChoice ? {} : { modelId: selectedChatModelId }),
        harnessId: ports.selectedRunModelChoice.harnessId ?? null, connectionId: ports.selectedRunModelChoice.connectionId }
        : { modelId: bootPermissionBinding.modelId, harnessId: bootPermissionBinding.harnessId, connectionId: bootPermissionBinding.connectionId }),
      authorityEpoch: modelAuthorityEpoch,
    },
  })
  const nativePermissionCatalog = permissionDiscovery.catalog
  const nativePermissionDiscoveryStatus = permissionDiscovery.status
  const [nativePermissionSelections, setNativePermissionSelections] = useState<AgentChatNativePermissionSessionSelections>(() => ({
    modelAuthorityIdentity,
    permissions: {} as Record<string, CodevalancheNativePermission>,
    /** N4 / B19: the conversation each pick was made in, per harness. */
    conversationIds: {} as Record<string, string>,
  }))
  // N4 / B19: leaving the New task for anything else drops an unrestricted
  // pick still bound to it, whichever path left it (sent, queued, abandoned).
  const previousConversationIdRef = useRef(input.conversationId)
  useEffect(() => {
    const left = previousConversationIdRef.current
    previousConversationIdRef.current = input.conversationId
    if (left === input.conversationId) return
    setNativePermissionSelections((current) => releaseAgentChatNativePermissionDraftSelections(current, left, input.conversationId))
  }, [input.conversationId])
  const workspaceNativePermissionsByHarness = selectWorkspaceNativePermissionSelections({
    selectionsAuthorityIdentity: nativePermissionSelections.modelAuthorityIdentity,
    currentAuthorityIdentity: modelAuthorityIdentity,
    selections: nativePermissionSelections.permissions,
  })
  // A saved conversation opens on its own mode, never on one picked in another.
  const nativePermissionsByHarness: Record<string, CodevalancheNativePermission> = isDraftWorkspaceConversationId(input.conversationId) ? {}
    : { ...(nativePermissionSelections.modelAuthorityIdentity === modelAuthorityIdentity ? nativePermissionSelections.conversationPicks?.[input.conversationId] : null) }
  // A New task follows the latest pick. N4 / B19: an unrestricted one stays in the conversation it was made in.
  for (const [harnessId, permission] of Object.entries(isDraftWorkspaceConversationId(input.conversationId) ? workspaceNativePermissionsByHarness : {})) {
    const scoped = selectConversationScopedNativePermissionSelection({
      harnessId, permission, conversationId: input.conversationId,
      selectedInConversationId: nativePermissionSelections.conversationIds?.[harnessId],
    })
    if (scoped) nativePermissionsByHarness[harnessId] = scoped
  }
  // The installed-harness truth the start screen reads, read here through the
  // same module-level warm cache the shell already populated — so the picker
  // costs no second probe and cannot hold a second opinion.
  const [runtimeInventory, setRuntimeInventory] = useState<{
    loaded: boolean
    inventory: CodevalancheDesktopRuntimeInventory | null
  }>({ loaded: false, inventory: null })
  const runtimeInventoryEventGenerationRef = useRef(0)
  useEffect(() => {
    const onRuntimeInventoryChanged = (event: Event) => {
      if (!(event instanceof CustomEvent)) return
      const snapshot = event.detail as {
        loaded?: boolean
        inventory?: CodevalancheDesktopRuntimeInventory | null
      } | null
      if (snapshot?.loaded && snapshot.inventory) {
        runtimeInventoryEventGenerationRef.current++
        setRuntimeInventory({ loaded: true, inventory: snapshot.inventory })
      }
    }
    window.addEventListener("codevalanche:runtime-inventory-changed", onRuntimeInventoryChanged)
    return () => window.removeEventListener("codevalanche:runtime-inventory-changed", onRuntimeInventoryChanged)
  }, [])
  useEffect(() => {
    let active = true
    const cancelWarmup = scheduleCodevalancheDesktopRuntimeInventoryAfterFirstPaint(() => {
      if (!active) return
      // "After first paint" is one frame, which on a boot is long before the
      // composer is admissible. The inventory answers which harnesses are
      // INSTALLED — a start-screen fact, never a submit-gate one — so it waits
      // behind the boot's request budget as well.
      void runAfterCodevalancheStudioBootAdmission(() => warmCodevalancheDesktopRuntimeInventory())
        .then((result) => {
          if (active && runtimeInventoryEventGenerationRef.current === 0) {
            setRuntimeInventory({ loaded: true, inventory: result.inventory })
          }
        })
        .catch(() => {
          // Unanswered stays unanswered: every harness row renders silent rather
          // than claiming a machine state nothing observed.
        })
    })
    return () => {
      active = false
      cancelWarmup()
    }
  }, [])
  return { codevalancheFirstSurface, permissionDiscovery, nativePermissionCatalog,
    nativePermissionDiscoveryStatus, nativePermissionSelections, setNativePermissionSelections,
    nativePermissionsByHarness, runtimeInventory, harnessConnectionId: selectedChatModelConnectionId }
}

type PreferencePorts = {
  input: NativePermissionInput
  selectedHarnessId: string | null
  nativePermissionEntryPoint: "projectless-task" | "project"
  modelAuthorityIdentity: string
  discovery: Omit<ReturnType<typeof useAgentChatNativePermissionDiscovery>, "harnessConnectionId"> & { harnessConnectionId?: string | null }
  runningPrompt?: { id: string; nativePermission?: CodevalancheNativePermission | null } | null
  readReportedRunId?: () => string | null
  /**
   * The Coordinator's window (its chat and the agent panels in it): the level
   * sent starts at full (15 Nov 2026 default), never at the level last picked
   * in another chat or project, and nothing there writes a workspace or app
   * preference. Since 8 Dec 2026 the Coordinator and its agents have no chip;
   * the app runs them at the project's level whatever is sent (missions.rs).
   */
  coordinator?: boolean
  /**
   * The Coordinator's own chat. It has no chip to change a level with, so a
   * level its conversation kept from the chip of 17 Nov is not read: it sends
   * full, also where the app leaves the level as sent (a project with no folder).
   */
  coordinatorOwn?: boolean
}

/** The full level each app harness runs a Coordinator at (15 Nov). */
const COORDINATOR_FULL: Record<string, string> = {
  "claude-code": "bypassPermissions", codex: ":danger-full-access", zcode: "yolo", "gemini-cli": "yolo",
}

/** The Coordinator's starting level as a stored preference (`null`: the harness's own default). */
function coordinatorFullPreference(harnessId: string | null): StudioChatWorkspaceNativePermissionStoredPreference | null {
  const value = harnessId ? COORDINATOR_FULL[harnessId] : undefined
  return value ? { contractId: harnessId, value } as unknown as StudioChatWorkspaceNativePermissionStoredPreference : null
}

const conversationPermissionWrites = new Map<string, Promise<void>>()
function writeConversationPermissionMode(url: string, permissionMode: string, isAuthorityCurrent?: () => boolean): Promise<void> {
  const pending = (conversationPermissionWrites.get(url) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    if (isAuthorityCurrent?.() === false) return
    const response = await requestCodevalancheRoute(url, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ permissionMode }), keepalive: true,
      timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
    })
    if (!response.ok) throw new StudioContainerError("conversation_permission_persistence_failed")
  })
  conversationPermissionWrites.set(url, pending)
  void pending.finally(() => {
    if (conversationPermissionWrites.get(url) === pending) conversationPermissionWrites.delete(url)
  }).catch(() => undefined)
  return pending
}

/** Owns current native permission resolution, admission, and durable selection. */
export function useAgentChatNativePermissionPreference(ports: PreferencePorts) {
  const { input, selectedHarnessId, nativePermissionEntryPoint, modelAuthorityIdentity, discovery } = ports
  const { nativePermissionsByHarness, nativePermissionCatalog, permissionDiscovery, setNativePermissionSelections } = discovery
  const permissionScope = JSON.stringify([modelAuthorityIdentity, input.selectedWorkspace.id,
    input.selectedWorkspace.rootDir, input.conversationId, selectedHarnessId])
  const reminder = useConversationPermissionSave(ports.coordinator || !selectedHarnessId || isDraftWorkspaceConversationId(input.conversationId)
    ? null : permissionScope)
  // A local reminder never grants a wider mode. Apply the existing unread
  // ceiling first, then the live catalog, just as for an explicit pick.
  const currentPick = selectedHarnessId ? nativePermissionsByHarness[selectedHarnessId] : null
  const restricted = reminder.unconfirmed && !currentPick ? resolveWorkspaceNativePermissionPreference({
    harnessId: selectedHarnessId, explicitlySelected: null, stored: null,
    conversationModeId: reminder.unconfirmed, entryPoint: nativePermissionEntryPoint, catalog: null,
  }) : null
  const pickedPermission = currentPick ?? restricted
  const permissionsUnread = nativePermissionCatalog?.harnessId !== selectedHarnessId
  // The one answer the button shows and Send carries.
  const nativePermission = selectedHarnessId && restricted?.value !== CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID
    ? resolveWorkspaceNativePermissionPreference({
      harnessId: selectedHarnessId,
      explicitlySelected: pickedPermission,
      stored: ports.coordinator ? coordinatorFullPreference(selectedHarnessId) : readStoredWorkspaceNativePermissionPreference({
        subject: input.composerDraftStorageSubject,
        workspaceId: input.selectedWorkspace.id,
        workspaceRoot: input.selectedWorkspace.rootDir,
        harnessId: selectedHarnessId,
      }),
      appStored: ports.coordinator ? null : readStoredAppNativePermissionPreference({
        subject: input.composerDraftStorageSubject,
        harnessId: selectedHarnessId,
      }),
      conversationModeId: ports.coordinatorOwn ? null : input.conversation?.permissionMode ?? null,
      entryPoint: nativePermissionEntryPoint,
      catalog: nativePermissionCatalog,
      coordinator: ports.coordinator,
      harnessModeId: permissionsUnread ? readCodevalancheStudioRememberedHarnessModeId({
        harnessId: selectedHarnessId, connectionId: discovery.harnessConnectionId, workspaceRoot: input.selectedWorkspace.rootDir,
      }) : null,
    })
    : null
  const nativePermissionPreferredProfileId = resolveWorkspaceNativePermissionPreferredProfileId({
    harnessId: selectedHarnessId,
    explicitlySelected: pickedPermission,
    stored: ports.coordinator ? coordinatorFullPreference(selectedHarnessId) : selectedHarnessId ? readStoredWorkspaceNativePermissionPreference({
      subject: input.composerDraftStorageSubject, workspaceId: input.selectedWorkspace.id,
      workspaceRoot: input.selectedWorkspace.rootDir, harnessId: selectedHarnessId,
    }) : null,
    appStored: !ports.coordinator && selectedHarnessId ? readStoredAppNativePermissionPreference({ subject: input.composerDraftStorageSubject, harnessId: selectedHarnessId }) : null,
    conversationModeId: ports.coordinatorOwn ? null : input.conversation?.permissionMode ?? null, entryPoint: nativePermissionEntryPoint,
    advertisedModeIds: permissionsUnread ? null : permissionDiscovery.vocabulary?.profiles.map(profile => profile.id) ?? [],
  })
  // What a new conversation is saved with: the person's choice, not the stricter mode sent while the CLI's modes are unread.
  const savedModeId = pickedPermission || ports.coordinator ? null
    : permissionsUnread ? nativePermissionPreferredProfileId : nativePermission?.value ?? null
  // A DOM gesture can select and send before React commits, and slash command
  // preparation can retain an older submit callback. The intent is synchronous;
  // each accepted send clones it once, before any asynchronous handover.
  const permissionForSubmitRef = useRef({ scope: permissionScope, permission: nativePermission, revision: 0, picked: Boolean(pickedPermission), savedModeId })
  const adoptedPermissionScopesRef = useRef(new Map<string, string>())
  const admittedPermissionRef = useRef<{ scope: string; revision: number; previousRunId?: string | null }>({ scope: permissionScope, revision: 0 })
  const previousIntent = permissionForSubmitRef.current
  const retainsIntent = previousIntent.scope === permissionScope || adoptedPermissionScopesRef.current.get(previousIntent.scope) === permissionScope
  permissionForSubmitRef.current = { scope: permissionScope, permission: nativePermission, revision: retainsIntent ? previousIntent.revision : 0,
    picked: Boolean(pickedPermission), savedModeId }
  const observedPromptRef = useRef<string | null>(null)
  if (ports.runningPrompt && observedPromptRef.current !== ports.runningPrompt.id) {
    observedPromptRef.current = ports.runningPrompt.id
    // Queue drain never rewrites its payload. A newly admitted queued snapshot
    // can acknowledge matching intent, while a later, different pick stays pending.
    if (JSON.stringify(ports.runningPrompt.nativePermission ?? null) === JSON.stringify(nativePermission)) {
      admittedPermissionRef.current = { ...admittedPermissionRef.current, scope: permissionScope, revision: permissionForSubmitRef.current.revision }
    }
  }
  const admitted = admittedPermissionRef.current
  // The last run's report describes the CLI's own setting: once the next message carries a mode, the button shows that mode.
  const nativePermissionHasPendingSelection = Boolean(pickedPermission)
    || Boolean(nativePermission && nativePermission.value !== CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID)
    || permissionForSubmitRef.current.revision >
    (admitted.scope === permissionScope || adoptedPermissionScopesRef.current.get(admitted.scope) === permissionScope ? admitted.revision : 0)
  /** `submitted`: the mode a Send under way left with. Only a newer pick replaces it, not the CLI's modes being read meanwhile. */
  function readNativePermissionForSubmit(submitted?: CodevalancheNativePermission | null): CodevalancheNativePermission | null {
    const current = permissionForSubmitRef.current
    const matches = current.scope === permissionScope || adoptedPermissionScopesRef.current.get(permissionScope) === current.scope
    if (!matches || !current.permission) return null
    return structuredClone(submitted && !current.picked && submitted.contractId === current.permission.contractId ? submitted : current.permission)
  }
  function shouldSuppressNativePermissionReport(runId: string | null | undefined): boolean {
    const accepted = admittedPermissionRef.current
    return accepted.previousRunId !== undefined && accepted.previousRunId === runId
      && (accepted.scope === permissionScope || adoptedPermissionScopesRef.current.get(accepted.scope) === permissionScope)
  }
  async function finalizeNativePermissionForSubmit(
    conversationId: string,
    provisionalConversation: boolean,
    confirmedMode?: string,
    isAuthorityCurrent = () => true,
    /** Once New task was opened again, its picks belong to the next message; this Send keeps the one it had. */
    readDetachedPermission?: () => { permission: CodevalancheNativePermission | null } | null,
    submitted?: CodevalancheNativePermission | null,
  ): Promise<CodevalancheNativePermission | null> {
    const readPermission = () => {
      const detached = readDetachedPermission?.()
      return detached ? detached.permission : readNativePermissionForSubmit(submitted)
    }
    const url = conversationPermissionUrl(conversationId)
    let savedMode = confirmedMode
    for (;;) {
      if (!isAuthorityCurrent()) return null
      const permission = readPermission()
      if (!permission) return null
      const modeToSave = readDetachedPermission?.() ? permission.value : permissionForSubmitRef.current.savedModeId ?? permission.value
      if (provisionalConversation && (savedMode !== modeToSave || conversationPermissionWrites.has(url))) {
        await writeConversationPermissionMode(url, modeToSave, isAuthorityCurrent)
        // A reopened New task can have the same scope string as an abandoned Send.
        if (!isAuthorityCurrent()) return null
        savedMode = modeToSave
        // A newer choice made during persistence still belongs to this Send.
        if (JSON.stringify(permission) !== JSON.stringify(readPermission())) continue
      }
      if (!readDetachedPermission?.()) admittedPermissionRef.current = { scope: permissionForSubmitRef.current.scope, revision: permissionForSubmitRef.current.revision, previousRunId: ports.readReportedRunId?.() }
      return permission
    }
  }
  // Lot C — C4: what the Browser panel's sends wait for, as the composer's Send does.
  const nativePermissionAdmission = useAgentChatNativePermissionAdmission({
    harnessId: selectedHarnessId, permission: nativePermission,
    discoveryStatus: permissionDiscovery.status, isPolicyCurrent: permissionDiscovery.isPolicyCurrent,
  })
  function handleSelectNativePermission(permission: CodevalancheNativePermission) {
    if (permission.contractId !== selectedHarnessId) return
    const validated = revalidateCodevalancheNativePermission({
      harnessId: selectedHarnessId, value: permission, catalog: nativePermissionCatalog,
    })
    permissionForSubmitRef.current = { scope: permissionScope, permission: structuredClone(validated), revision: permissionForSubmitRef.current.revision + 1, picked: true, savedModeId: null }
    setNativePermissionSelections((current) =>
      recordAgentChatNativePermissionPick(current, modelAuthorityIdentity, input.conversationId, permission))
    // A stale menu can outlive its catalog. Keep the attempted explicit choice
    // as refused intent, so an immediate Send cannot use the earlier mode.
    if (!validated) return
    if (!ports.coordinator) writeStoredWorkspaceNativePermissionPreference({
      subject: input.composerDraftStorageSubject,
      workspaceId: input.selectedWorkspace.id,
      workspaceRoot: input.selectedWorkspace.rootDir,
      permission,
    })
    if (!ports.coordinator) writeStoredAppNativePermissionPreference({
      subject: input.composerDraftStorageSubject,
      permission,
    })
    persistConversationPermissionMode(permission.value)
  }
  // The conversation remembers its OWN permission mode, next to the model
  // choice and on the same PATCH route, so reopening it restores the mode it
  // was left in rather than the project's last one.
  function persistConversationPermissionMode(permissionMode: string) {
    if (isDraftWorkspaceConversationId(input.conversationId)) return
    const write = writeConversationPermissionMode(conversationPermissionUrl(input.conversationId), permissionMode)
    reminder.track(permissionMode, write)
  }
  function conversationPermissionUrl(conversationId: string) {
    return codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param", input.selectedWorkspace.id, conversationId)
  }
  /**
   * N4 / B19: a New task that becomes a conversation keeps the picks made on
   * it; the conversation is also born with its permission mode
   * (`agentChatDraftConversationMaterialization.ts`).
   */
  function adoptNativePermissionSelectionsForConversation(fromConversationId: string, toConversationId: string) {
    const from = JSON.stringify([modelAuthorityIdentity, input.selectedWorkspace.id, input.selectedWorkspace.rootDir, fromConversationId, selectedHarnessId])
    const to = JSON.stringify([modelAuthorityIdentity, input.selectedWorkspace.id, input.selectedWorkspace.rootDir, toConversationId, selectedHarnessId])
    adoptedPermissionScopesRef.current.set(from, to)
    setNativePermissionSelections((current) =>
      adoptAgentChatNativePermissionSessionSelections(current, fromConversationId, toConversationId))
  }
  return { nativePermission, nativePermissionPreferredProfileId, nativePermissionAdmission, nativePermissionHasPendingSelection, shouldSuppressNativePermissionReport, handleSelectNativePermission, readNativePermissionForSubmit, finalizeNativePermissionForSubmit,
    adoptNativePermissionSelectionsForConversation, dismissPermissionSaveError: reminder.dismissPermissionSaveError }
}
