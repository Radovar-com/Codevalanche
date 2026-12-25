/** Which permission mode a conversation opens on and sends, from what was picked and remembered. */
import {
  createCodevalancheNativePermissionFromCatalog,
  createCodevalancheHarnessDefaultNativePermission,
  normalizeCodevalancheNativePermission,
  revalidateCodevalancheNativePermission,
  type CodevalancheNativePermissionCatalog,
  type CodevalancheNativePermission,
} from "../../../../lib/ai/codevalancheNativePermission.ts"
import {
  resolveCodevalancheStudioPermissionModeSelection,
  type CodevalancheStudioPermissionModeEntryPoint,
} from "../codevalancheStudioPermissionModes.ts"
import type { StudioChatWorkspaceNativePermissionStoredPreference } from "./studioComposerDraftStorage.ts"

function readStoredPermissionModeId(
  stored: StudioChatWorkspaceNativePermissionStoredPreference | null | undefined,
): string | null {
  if (!stored) return null
  if ("kind" in stored) return stored.kind === "native" ? stored.permission.value : null
  return stored.value
}

/** A remembered choice is presentation only until a fresh catalog allows it. */
export function resolveWorkspaceNativePermissionPreferredProfileId(input: {
  harnessId: string | null
  explicitlySelected: CodevalancheNativePermission | null | undefined
  stored: StudioChatWorkspaceNativePermissionStoredPreference | null | undefined
  appStored: StudioChatWorkspaceNativePermissionStoredPreference | null | undefined
  conversationModeId: string | null
  entryPoint: CodevalancheStudioPermissionModeEntryPoint
  /** null while the CLI's modes are unread: the remembered choice itself, whatever is sent for it meanwhile. */
  advertisedModeIds: readonly string[] | null
}): string | null {
  const explicit = normalizeCodevalancheNativePermission(input.explicitlySelected, input.harnessId)
  if (explicit) return explicit.value
  const workspaceModeId = readStoredPermissionModeId(input.stored), appModeId = readStoredPermissionModeId(input.appStored)
  return resolveCodevalancheStudioPermissionModeSelection({
    harnessId: input.harnessId,
    advertisedModeIds: input.advertisedModeIds ?? [input.conversationModeId, workspaceModeId, appModeId].filter((id) => id !== null),
    entryPoint: input.entryPoint, conversationModeId: input.conversationModeId, workspaceModeId, appModeId,
  }).modeId
}

/**
 * The composer never opens on "no selection". Precedence, highest first:
 *
 *   the mode picked in THIS session
 *     -> the conversation's own remembered mode
 *     -> the workspace's last used mode for that harness
 *     -> the app-wide last used mode for that harness
 *     -> the harness's own setting (#54, owner 11 Oct 2026: for Claude Code,
 *        Codex and ZCode the internal "nothing picked" selection, which
 *        launches with no permission of Codevalanche's at all and which the
 *        picker shows as the mode the harness reports, never as a row)
 *
 * The entry point decides how much of the chain applies: a brand-new project
 * has no workspace history to inherit, and a task with no project starts at
 * the harness default.
 */
export function resolveWorkspaceNativePermissionPreference(input: {
  harnessId: string | null | undefined
  explicitlySelected: CodevalancheNativePermission | null | undefined
  stored: StudioChatWorkspaceNativePermissionStoredPreference | null | undefined
  appStored?: StudioChatWorkspaceNativePermissionStoredPreference | null
  conversationModeId?: string | null
  entryPoint?: CodevalancheStudioPermissionModeEntryPoint
  catalog: CodevalancheNativePermissionCatalog | null | undefined
  /** The mode the CLI itself starts in, when known; it bounds what is sent while its modes are unread. */
  harnessModeId?: string | null
  /** The Coordinator's window: its level is the runtime's, so with the modes unread none is sent. */
  coordinator?: boolean
}): CodevalancheNativePermission | null {
  if (!input.harnessId) return null
  const harnessId = input.harnessId
  const unread = input.catalog?.harnessId !== harnessId && !input.coordinator
  const catalogOf = (id: string) => ({ harnessId, providerSupported: true, profiles: [{ id, description: null, allowed: true }] })
  const explicit = revalidateCodevalancheNativePermission({
    catalog: input.catalog,
    harnessId: input.harnessId,
    value: input.explicitlySelected,
  })
  if (explicit) return explicit
  if (input.explicitlySelected) {
    // Unread, a pick at least as strict as asking is sent as shown; any other holds Send until it is confirmed.
    const picked = input.explicitlySelected.value
    return unread && resolveCodevalancheStudioPermissionModeSelection({
      harnessId, advertisedModeIds: [], entryPoint: "projectless-task", conversationModeId: picked, unread: { harnessModeId: null },
    }).modeId === picked
      ? revalidateCodevalancheNativePermission({ harnessId, value: input.explicitlySelected, catalog: catalogOf(picked) })
      : null
  }
  const catalog = input.catalog?.harnessId === input.harnessId && input.catalog.providerSupported
    ? input.catalog
    : null
  const selection = resolveCodevalancheStudioPermissionModeSelection({
    harnessId: input.harnessId,
    advertisedModeIds: catalog?.profiles.filter((profile) => profile.allowed).map((profile) => profile.id) ?? [],
    entryPoint: input.entryPoint ?? "project",
    conversationModeId: input.conversationModeId ?? null,
    workspaceModeId: readStoredPermissionModeId(input.stored),
    appModeId: readStoredPermissionModeId(input.appStored),
    ...(unread ? { unread: { harnessModeId: input.harnessModeId ?? null } } : {}),
  })
  const resolved = selection.modeId
    ? createCodevalancheNativePermissionFromCatalog({
      catalog: unread ? catalogOf(selection.modeId) : catalog,
      harnessId: input.harnessId,
      profileId: selection.modeId,
    })
    : null
  // Nothing remembered that can be sent: send as the harness default and let the CLI decide.
  return resolved ?? createCodevalancheHarnessDefaultNativePermission(input.harnessId)
}
