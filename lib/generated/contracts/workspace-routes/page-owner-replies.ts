// Generated from export_page_owner_replies. Do not edit.
import { z } from "zod"

export const Anchor = z.object({
  anchorId: z.string().nullable(),
  elementText: z.string().nullable(),
  htmlExcerpt: z.string(),
  prefix: z.string().nullable(),
  quote: z.string().nullable(),
  selector: z.string(),
  suffix: z.string().nullable(),
  version: z.number().int().nonnegative(),
}).strict()

export const AnchoredElement = z.object({
  anchor: Anchor,
  tag: z.string(),
}).strict()

export const Author = z.object({
  agent: z.string(),
  conversationId: z.string().nullable(),
}).strict()

export const BoardAuthor = z.object({
  agent: z.string(),
  conversationId: z.string().nullable(),
}).strict()

export const Frame = z.object({
  agentChanged: z.boolean(),
  height: z.number(),
  locked: z.boolean(),
  name: z.string(),
  pageId: z.string(),
  previousVersion: z.number().int().nonnegative().optional(),
  version: z.number().int().nonnegative(),
  width: z.number(),
  x: z.number(),
  y: z.number(),
}).strict()

export const Note = z.object({
  id: z.string(),
  kind: z.string(),
  text: z.string(),
  x: z.number(),
  y: z.number(),
}).strict()

export const Board = z.object({
  boardId: z.string(),
  chosen: z.string().nullable(),
  createdBy: BoardAuthor.optional(),
  createdByRunId: z.string().optional(),
  frames: z.array(Frame),
  link: z.string(),
  notes: z.array(Note),
  title: z.string(),
  version: z.number().int().nonnegative(),
}).strict()

export const BoardDetail = z.object({
  board: Board,
  ok: z.literal(true),
  versions: z.array(z.number().int().nonnegative()),
  workspaceId: z.string(),
}).strict()

export const BoardSaved = z.object({
  board: Board,
  ok: z.literal(true),
  workspaceId: z.string(),
}).strict()

export const Comment = z.object({
  agentLabel: z.string().optional(),
  at: z.string(),
  author: z.string(),
  id: z.string(),
  text: z.string(),
}).strict()

export const Version = z.object({
  at: z.string(),
  by: z.json(),
  bytes: z.number().int().nonnegative(),
  checks: z.json().nullable(),
  sha256: z.string(),
  summary: z.string().nullable(),
  version: z.number().int().nonnegative(),
}).strict()

export const Page = z.object({
  createdAt: z.string(),
  createdBy: Author,
  createdByRunId: z.string().optional(),
  kind: z.string(),
  latestVersion: z.number().int().nonnegative(),
  pageId: z.string(),
  projectId: z.string(),
  source: z.json(),
  title: z.string(),
  versions: z.array(Version),
}).strict()

export const PageDetail = z.object({
  ok: z.literal(true),
  page: Page,
  pageId: z.string(),
  source: z.string(),
  version: z.number().int().nonnegative(),
  workspaceId: z.string(),
}).strict()

export const Sent = z.object({
  at: z.string(),
  conversationId: z.string(),
  turnId: z.string(),
}).strict()

export const Thread = z.object({
  additionalAnchors: z.array(AnchoredElement).optional(),
  anchor: Anchor,
  comments: z.array(Comment),
  id: z.string(),
  pageId: z.string(),
  resolvedBy: z.string().nullable(),
  sent: Sent.nullable(),
  status: z.string(),
  tag: z.string(),
}).strict()

export const ThreadAction = z.object({
  ok: z.literal(true),
  pageId: z.string(),
  threads: z.array(Thread),
}).strict()

export const ThreadList = z.object({
  latestVersion: z.number().int().nonnegative(),
  ok: z.literal(true),
  pageId: z.string(),
  threads: z.array(Thread),
}).strict()
