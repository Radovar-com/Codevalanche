// Generated from export_workspace_artifact_replies. Do not edit.
import { z } from "zod"

export const ArtifactFile = z.object({
  content: z.string().nullable(),
  html: z.string().optional(),
  kind: z.string(),
  missing: z.boolean(),
  modifiedAt: z.string().nullable(),
  path: z.string(),
  size: z.number().int().nonnegative(),
  title: z.string(),
}).strict()

export const ArtifactDocument = z.object({
  canOpenExternally: z.boolean(),
  document: ArtifactFile,
  ok: z.literal(true),
  workspaceId: z.string(),
}).strict()

export const ArtifactFailure = z.object({
  code: z.string(),
  ok: z.literal(false),
}).strict()

export const ArtifactRow = z.object({
  agent: z.string(),
  conversationId: z.string(),
  createdAt: z.string(),
  fromAgentCopy: z.boolean().optional(),
  missing: z.boolean(),
  modifiedAt: z.string().nullable(),
  path: z.string(),
  size: z.number().int().nonnegative(),
}).strict()

export const ArtifactList = z.object({
  boards: z.array(z.unknown()).optional(),
  canOpenExternally: z.boolean(),
  documents: z.array(ArtifactRow),
  ok: z.literal(true),
  pages: z.array(z.unknown()).optional(),
  pagesAtLimit: z.boolean().optional(),
  workspaceId: z.string(),
}).strict()

export const ArtifactOpened = z.object({
  ok: z.literal(true),
}).strict()

export const FileQuestion = z.object({
  messageId: z.string().nullable(),
  text: z.string().nullable(),
}).strict()

export const FileRevision = z.object({
  atMs: z.number().int(),
  digest: z.string(),
  turn: z.string().nullable(),
}).strict()

export const FileHistory = z.object({
  asked: FileQuestion.nullable(),
  conversationId: z.string().nullable(),
  current: z.string().nullable(),
  fromAgentCopy: z.boolean(),
  historyUnread: z.boolean(),
  missing: z.boolean(),
  modifiedAtMs: z.number().int().nonnegative().nullable(),
  ok: z.literal(true),
  path: z.string(),
  size: z.number().int().nonnegative().nullable(),
  versions: z.array(FileRevision),
  workspaceId: z.string(),
}).strict()

export const FileRestored = z.object({
  current: z.string(),
  ok: z.literal(true),
}).strict()

export const PageAction = z.object({
  ok: z.literal(true),
  pageId: z.string(),
  workspaceId: z.string(),
}).strict()

export const PageCapture = z.object({
  height: z.number().int().nonnegative(),
  ok: z.literal(true),
  pageId: z.string(),
  png: z.string(),
  version: z.number().int().nonnegative(),
  width: z.number().int().nonnegative(),
  workspaceId: z.string(),
}).strict()

export const PageSaved = z.object({
  ok: z.literal(true),
  pageId: z.string(),
  version: z.number().int().nonnegative(),
  workspaceId: z.string(),
}).strict()

export const PageSource = z.object({
  ok: z.literal(true),
  path: z.string(),
  source: z.string(),
  workspaceId: z.string(),
}).strict()

export const RecordedMedia = z.object({
  documents: z.array(ArtifactRow).optional(),
  mediaRevision: z.string().optional(),
  ok: z.literal(true),
  unchanged: z.literal(true).optional(),
  workspaceId: z.string(),
}).strict()
