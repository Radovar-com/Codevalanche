// Generated from native Studio configuration receipts. Do not edit.
import { z } from "zod"

export function isConfigurationObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}
const documentObject = z.custom<Record<string, unknown>>(isConfigurationObject)

export const NativeAppState = z.object({
  ok: z.literal(true),
  studioUiState: documentObject,
})
export const NativeDrafts = z.object({
  composerDrafts: documentObject,
  draftRevision: z.string().nullable().optional(),
  ok: z.literal(true),
  unresolvedDraftChoices: z.array(z.string()).optional(),
  waitingEditMove: z.literal(true).optional(),
  waitingEditMoved: z.literal(true).optional(),
  workspaceId: z.string(),
})
export const NativeFlags = z.object({
  flags: z.object({
    phoneCompanion: z.object({
      defaultEnabled: z.boolean(),
      enabled: z.boolean(),
      localChoice: z.boolean().nullable(),
      remotelyDisabled: z.boolean(),
      source: z.enum(["default","local","environment","remote"]),
    }),
  }),
  ok: z.literal(true),
})
export const NativeSettings = z.object({
  backupFileName: z.string().nullable().optional(),
  error: z.string().nullable(),
  loadError: z.string().optional(),
  loadState: z.string(),
  ok: z.boolean(),
  providerReadiness: z.array(z.unknown()),
  quickAskShortcutHeld: z.literal(true).optional(),
  revision: z.string(),
  runtimeInventory: documentObject.nullable().optional(),
  runtimeInventoryPending: z.boolean().optional(),
  settings: documentObject,
  settingsAuthority: documentObject,
  settingsPath: z.string().nullable(),
  source: z.string(),
  statusCode: z.number().int(),
  warnings: z.array(z.unknown()).optional(),
  writable: z.boolean(),
})
export const restoreSettingsAction = "restore_damaged_file"
export const maxCollapsedProjects = 2000
export const maxConversationDrafts = 250
export const maxRendererPreferenceUnits = 32000
export const maxSidebarCharacters = 200000
