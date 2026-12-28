// Generated from the native archive and import writers. Do not edit.
import { z } from "zod"
import { codevalancheRoutePath } from "../workspace-routes/index.ts"
import { ArchivePlan as Plan, ArchiveConfirmation as Confirmation } from "../workspace-routes/archive-reads.ts"

export const ImportRun = z.object({
  id: z.string(),
  sourceId: z.string(),
  mode: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  conversationsImported: z.number().int().nonnegative(),
  conversationsUpdated: z.number().int().nonnegative(),
  messagesImported: z.number().int().nonnegative(),
  conversationsForked: z.number().int().nonnegative().optional(),
  conversationsSkipped: z.number().int().nonnegative().optional(),
  error: z.string().nullable(),
})

export const ImportProvenance = z.object({
  sourceId: z.string(),
  sourceLabel: z.string(),
  externalId: z.string(),
  workspaceId: z.string(),
  conversationId: z.string(),
  tracking: z.boolean(),
  generation: z.number().int().nonnegative(),
  hasLocalMessages: z.boolean(),
  pendingUpstreamMessageCount: z.number().int().nonnegative(),
  lastSyncAt: z.string().nullable(),
  trackingConversationId: z.string(),
  supportsForceSync: z.boolean(),
})

const AutosyncState = z.object({
  enabled: z.boolean(),
  updatedAt: z.string().nullable(),
})

const SourceState = z.object({
  lastSyncAt: z.string().nullable(),
})

export const Detection = z.object({
  sourceId: z.string(),
  label: z.string(),
  installed: z.boolean(),
  available: z.boolean(),
  unavailableReason: z.string().nullable(),
  conversationCount: z.number().int().nonnegative(),
  storagePath: z.string().nullable(),
})

const Health = z.object({
  running: z.boolean(),
  healthy: z.boolean(),
  watchedPathCount: z.number().int().nonnegative(),
  failedPathCount: z.number().int().nonnegative(),
  retryScheduled: z.boolean(),
})

export const Reference = z.object({
  workspaceId: z.string(),
  conversationId: z.string(),
})

const ArchiveSettings = z.object({
  autoArchiveInactiveConversations: z.boolean(),
  archiveAfterDays: z.number().int().nonnegative(),
})

export const SourceList = z.object({
  ok: z.literal(true),
  sources: z.array(Detection),
  manualT3: z.boolean().optional(),
})

const PreviewSource = z.object({
  sourceId: z.string(),
  label: z.string(),
  installed: z.boolean(),
  available: z.boolean(),
  conversationCount: z.number().int().nonnegative(),
  unavailableReason: z.string().nullable(),
  storagePath: z.string().nullable(),
})

export const Preview = z.object({
  ok: z.literal(true),
  manualT3: z.boolean(),
  t3Preview: z.string().nullable(),
  sources: z.array(PreviewSource),
})

const ImportCandidate = z.object({
  sourceId: z.string(),
  externalId: z.string(),
  title: z.string(),
  sourcePath: z.string().nullable(),
  updatedAt: z.string().nullable(),
  preview: z.string(),
})

const Candidates = z.object({
  ok: z.literal(true),
  conversations: z.array(ImportCandidate),
  incomplete: z.boolean(),
})

export const Status = z.object({
  ok: z.literal(true),
  autosync: AutosyncState,
  sync: Health,
  sources: z.record(z.string(), SourceState),
  mappedConversationCount: z.number().int().nonnegative(),
  releasedConversationCount: z.number().int().nonnegative(),
  history: z.array(ImportRun),
})

export const Autosync = z.object({
  ok: z.literal(true),
  autosync: AutosyncState,
})

const Runs = z.object({
  ok: z.literal(true),
  runs: z.array(ImportRun),
})

const FileRun = z.object({
  ok: z.literal(true),
  run: ImportRun,
})

export const Provenance = z.object({
  ok: z.literal(true),
  provenance: ImportProvenance.nullable(),
})

export const SyncRow = z.object({
  outcome: z.string(),
  messagesImported: z.number().int().nonnegative(),
  trackingConversationId: z.string(),
  forkedConversationId: z.string().nullable(),
  forkedTitle: z.string().nullable(),
  error: z.string().nullable(),
})

export const Sync = z.object({
  ok: z.literal(true),
  result: SyncRow,
})

export const RemovedProject = z.object({
  workspaceId: z.string(),
  name: z.string(),
  kind: z.string(),
  codeFolder: z.string(),
  removedAt: z.string(),
  cleanupIncomplete: z.boolean().optional(),
})

export const UnlistedProject = z.object({
  workspaceId: z.string(),
  kind: z.string(),
  path: z.string(),
  reason: z.string().nullable(),
  since: z.string(),
  name: z.string(),
})

const Projects = z.object({
  ok: z.literal(true),
  projects: z.array(RemovedProject),
  unlisted: z.array(UnlistedProject),
})

export const ProjectFailure = z.object({
  workspaceId: z.string(),
  reason: z.string(),
})

const DeletedProjects = z.object({
  ok: z.literal(true),
  deleted: z.array(z.string()),
  failed: z.array(ProjectFailure),
})

const Failed = z.object({
  workspaceId: z.string(),
  conversationId: z.string(),
  reason: z.string(),
})

const DeletedChats = z.object({
  ok: z.literal(true),
  deleted: z.array(Reference),
  failed: z.array(Failed),
})

const Sweep = z.object({
  ok: z.literal(true),
  plan: Plan,
  unevaluatedWorkspaceIds: z.array(z.string()),
  confirmation: Confirmation,
  settings: ArchiveSettings,
})

const MessageError = z.object({
  ok: z.literal(false),
  error: z.string(),
  issues: z.array(z.object({}).passthrough()).optional(),
})

const CodeError = z.object({
  ok: z.literal(false),
  errorCode: z.string(),
})

export const CatalogEntry = z.object({
  workspace: z.object({}).passthrough(),
  conversation: z.object({}).passthrough(),
  fileNames: z.array(z.string()).optional(),
})

const CatalogPage = z.object({
  ok: z.literal(true),
  entries: z.array(CatalogEntry),
  failedWorkspaceIds: z.array(z.string()),
  nextCursor: z.string().nullable(),
})

const CatalogError = z.object({
  ok: z.literal(false),
  errorCode: z.string(),
  error: z.string(),
})

const CatalogIssue = z.object({
  code: z.string(),
  path: z.array(z.string()),
  message: z.string(),
})

const CatalogInvalid = z.object({
  ok: z.literal(false),
  error: z.string(),
  errorCode: z.string(),
  issues: z.array(CatalogIssue),
})

const queryError = "archive_catalog_query_invalid"
const queryFailure = CatalogInvalid.strict().extend({
  errorCode: z.literal(queryError), issues: z.array(CatalogIssue.strict()).min(1),
})
const catalogFailure = CatalogError.strict().refine(body => body.errorCode !== queryError)

export const archiveImport = {
  ImportSources: {
    method: "GET", path: codevalancheRoutePath("/api/codevalanche-desktop/import/sources"),
    response: z.union([Candidates.strict(), Preview.strict(), SourceList.strict()]),
    failure: MessageError,
    request: {"query":{"apps?":"string"},"views":["settings","zcode","t3-code","conversations"]},
    status: 200,
    errors: [405,413,500],
    limits: {},
    maxBodyBytes: 1048576,
    deadlines: {"client":"read","nativeMs":null},
  },
  ImportStatus: {
    method: "GET", path: codevalancheRoutePath("/api/codevalanche-desktop/import/status"),
    response: Status,
    failure: MessageError,
    request: {"query":{}},
    status: 200,
    errors: [405,413,500],
    limits: {},
    maxBodyBytes: 1048576,
    deadlines: {"client":"read","nativeMs":null},
  },
  ImportRunPost: {
    method: "POST", path: codevalancheRoutePath("/api/codevalanche-desktop/import/run"),
    response: Runs,
    failure: MessageError,
    request: {"body":{"sourceId?":"string","includeZcode?":"boolean","t3Preview?":"string","selection?":"ImportSelection"},"sources":["claude-code","codex","cursor","zcode"],"withPreview":"t3-code","withSelection":"single","invalidJson":"emptyObject"},
    status: 200,
    errors: [400,405,409,413,500,"invalid_type","invalid_value"],
    limits: {"t3PreviewHexBytes":64},
    maxBodyBytes: 1048576,
    deadlines: {"client":"write","nativeMs":null},
  },
  ImportAutosync: {
    method: "POST", path: codevalancheRoutePath("/api/codevalanche-desktop/import/autosync"),
    response: Autosync,
    failure: MessageError,
    request: {"body":{"enabled":"boolean"}},
    status: 200,
    errors: [400,405,413,500,"invalid_type"],
    limits: {},
    maxBodyBytes: 1048576,
    deadlines: {"client":"write","nativeMs":null},
  },
  ImportFile: {
    method: "POST", path: codevalancheRoutePath("/api/codevalanche-desktop/import/chatgpt-export"),
    response: FileRun,
    failure: MessageError,
    request: {"body":{"filePath":"string"}},
    status: 200,
    errors: [400,404,405,413,500,"invalid_type","too_small","too_big"],
    limits: {"filePathUtf16":[1,2048]},
    maxBodyBytes: 1048576,
    deadlines: {"client":"write","nativeMs":null},
  },
  ImportConversation: {
    method: "GET", path: codevalancheRoutePath("/api/codevalanche-desktop/import/conversation"),
    response: Provenance,
    failure: MessageError,
    request: {"query":{"workspaceId":"string","conversationId":"string","checkUpstream?":"string"}},
    status: 200,
    errors: [400,405,413,500,"too_big"],
    limits: {"idScalars":512,"checkUpstreamScalars":8},
    maxBodyBytes: 1048576,
    deadlines: {"client":"localRead","nativeMs":null},
  },
  ImportSync: {
    method: "POST", path: codevalancheRoutePath("/api/codevalanche-desktop/import/conversation/sync"),
    response: Sync,
    failure: MessageError,
    request: {"body":{"workspaceId":"string","conversationId":"string"}},
    status: 200,
    errors: [400,405,413,500,"invalid_type","too_small","too_big"],
    limits: {"idUtf16":[1,160]},
    maxBodyBytes: 1048576,
    deadlines: {"client":"write","nativeMs":null},
  },
  ArchiveProjects: {
    method: "GET", path: codevalancheRoutePath("/api/codevalanche-desktop/archive/workspaces"),
    response: Projects,
    failure: MessageError,
    request: {"query":{}},
    status: 200,
    errors: [405,413,500],
    limits: {"rowsPerList":5000},
    maxBodyBytes: 1048576,
    deadlines: {"client":"read","nativeMs":null},
  },
  ArchiveRemove: {
    method: "DELETE", path: codevalancheRoutePath("/api/codevalanche-desktop/archive/workspaces"),
    response: DeletedProjects,
    failure: z.union([MessageError.strict(), CodeError.strict()]),
    request: {"body":{"workspaceIds":"string[]"},"strict":true},
    status: 200,
    errors: [400,405,413,500,"removed_projects_delete_invalid","invalid_json"],
    limits: {"workspaceIds":[1,500],"idAsciiBytes":[1,128]},
    maxBodyBytes: 1048576,
    deadlines: {"client":"write","nativeMs":null},
  },
  ArchiveDelete: {
    method: "DELETE", path: codevalancheRoutePath("/api/codevalanche-desktop/archive/conversations/delete"),
    response: DeletedChats,
    failure: z.union([MessageError.strict(), CodeError.strict()]),
    request: {"body":{"projectId":"string","conversationIds":"Reference[]"},"strict":true,"projectless":"codevalanche:projectless-tasks"},
    status: 200,
    errors: [400,405,413,500,"archive_delete_invalid","invalid_json","changed","running","forbidden","error"],
    limits: {"conversationIds":[1,25000],"idAsciiBytes":[1,128],"conversationIdUtf16":[1,96]},
    maxBodyBytes: 1048576,
    deadlines: {"client":"write","nativeMs":null},
  },
  ArchiveSweep: {
    method: "GET", path: codevalancheRoutePath("/api/codevalanche-desktop/archive/sweep-plan"),
    response: Sweep,
    failure: MessageError,
    request: {"query":{"preview?":"string","previewDays?":"string"}},
    status: 200,
    errors: [400,405,413,500,"archive_sweep_plan_query_invalid","too_big","invalid_format"],
    limits: {"previewScalars":8,"previewDaysDigits":[1,6]},
    maxBodyBytes: 1048576,
    deadlines: {"client":"read","nativeMs":null},
  },
  ArchiveCatalog: {
    method: "GET", path: codevalancheRoutePath("/api/codevalanche-desktop/archive/conversations"),
    response: CatalogPage,
    failure: z.union([queryFailure, catalogFailure]),
    request: {"query":{"limit?":"string","cursor?":"string","details?":"string"}},
    status: 200,
    errors: [400,409,500,503,"archive_catalog_query_invalid","archive_catalog_restart_required","archive_catalog_capacity_exceeded","archive_catalog_unavailable"],
    limits: {"limitDigits":6,"cursorUtf16":8192,"page":200,"entries":25000,"bytes":33554432,"snapshotMs":60000},
    deadlines: {"client":"read","nativeMs":null},
  },
} as const

export type ArchiveImportInput = {
  ImportSources: { apps?: string }
  ImportStatus: Record<string, never>
  ImportRunPost: { sourceId?: string; includeZcode?: boolean; t3Preview?: string; selection?: { sourceId: string; preview: string } }
  ImportAutosync: { enabled: boolean }
  ImportFile: { filePath: string }
  ImportConversation: { workspaceId: string; conversationId: string; checkUpstream?: string }
  ImportSync: { workspaceId: string; conversationId: string }
  ArchiveProjects: Record<string, never>
  ArchiveRemove: { workspaceIds: string[] }
  ArchiveDelete: { projectId: string; conversationIds: readonly z.infer<typeof Reference>[] }
  ArchiveSweep: { preview?: string; previewDays?: string }
  ArchiveCatalog: { limit?: string; cursor?: string; details?: string }
}

type Read = { [K in keyof typeof archiveImport]: typeof archiveImport[K]["method"] extends "GET" ? K : never }[keyof typeof archiveImport]
export function archiveImportQuery<K extends Read>(name: K, input: ArchiveImportInput[K]) {
  const query = Object.entries(input).filter(([, value]) => value !== undefined)
    .map(([key, value]) => key + "=" + encodeURIComponent(String(value))).join("&")
  return archiveImport[name].path + (query ? "?" + query : "")
}

export function acceptsArchiveImport(operation: keyof typeof archiveImport, response: { ok?: boolean; status?: number | null }) {
  return response.ok !== false && (response.status === undefined || response.status === archiveImport[operation].status)
}
