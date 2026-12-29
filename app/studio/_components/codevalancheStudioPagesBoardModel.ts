import { isDraftWorkspaceConversationId } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { ShelfVideo } from "./video/videoShelfRows.ts"
import { artifactKind, safeArtifactPath, workspaceArtifactRecordKey, type WorkspaceArtifact } from "../../../lib/codevalanche/workspace/workspaceArtifactsModel.ts"
import { readBoards, readDamagedBoards, type DamagedBoard, type StudioBoard } from "./studioBoard.ts"
import { nameCodevalancheStudioSameNamedProjects } from "./codevalancheStudioProjectTabsModel.ts"
import { readDamagedPages, readPublishedPages, type DamagedPage, type PublishedPage } from "./codevalancheStudioPublishedPages.ts"

/**
 * The Pages screen (owner, 22 Dec 2026): what agents made, from every project,
 * in one list. Pure: the hook hands in what each project's store answered.
 */
export type PagesFilter = "all" | "page" | "video" | "image" | "pdf"
export type CodevalancheStudioPageOrBoard = {
  readonly createdAt?: string | null
  readonly key: string
  readonly workspaceId: string
  readonly projectName: string
  readonly title: string
  readonly changedAt: string | null
  /** The conversation that made it, as the store recorded it; it may be gone since. */
  readonly conversationId: string | null
  /** What the search reads: the title, and for a board its pages' names. */
  readonly searchText: string
} & ({ readonly kind: "image" | "pdf"; readonly file: WorkspaceArtifact } | { readonly kind: "page"; readonly page: PublishedPage } | { readonly kind: "board"; readonly board: StudioBoard } | { readonly kind: "damagedBoard" } | { readonly kind: "damagedPage" } | { readonly kind: "video"; readonly video: ShelfVideo })
/** What an agent made, opened by the pages pane; a video opens in its editor. */
export type CodevalancheStudioPageItem = Exclude<CodevalancheStudioPageOrBoard, { kind: "video" }>

export type CodevalancheStudioPagesBoardRows = { readonly documents?: readonly WorkspaceArtifact[]; readonly createdAt?: Readonly<Record<string, string>>; readonly pages: readonly PublishedPage[]; readonly boards: readonly StudioBoard[]; readonly damagedBoards: readonly DamagedBoard[]; readonly damagedPages: readonly DamagedPage[]; readonly changedAt: Readonly<Record<string, string>> }

/** Only records returned by the artifacts route. A path without its owning
 * conversation could otherwise resolve against a different agent's copy. */
export function recordedFiles(value: unknown): WorkspaceArtifact[] {
  const files = new Map<string, WorkspaceArtifact>()
  if (!Array.isArray(value)) return []
  for (const row of value) {
    if (row?.missing !== false || typeof row.path !== "string" ||
      typeof row.conversationId !== "string" || !row.conversationId.trim() ||
      (row.fromAgentCopy !== undefined && typeof row.fromAgentCopy !== "boolean")) continue
    const path = safeArtifactPath(row.path)
    if (!path || (artifactKind(path) !== "image" && !/\.pdf$/iu.test(path))) continue
    const file: WorkspaceArtifact = {
      path, conversationId: row.conversationId, agent: typeof row.agent === "string" ? row.agent.trim() : "",
      createdAt: typeof row.createdAt === "string" ? row.createdAt : "",
      modifiedAt: typeof row.modifiedAt === "string" ? row.modifiedAt : null,
      missing: false, size: Number.isSafeInteger(row.size) ? row.size : 0,
      ...(row.fromAgentCopy === true ? {fromAgentCopy: true} : {}),
    }
    const key = workspaceArtifactRecordKey(file)
    const previous = files.get(key)
    if (!previous || timeOf(previous.createdAt) < timeOf(file.createdAt)) files.set(key, file)
  }
  return [...files.values()]
}

/** One project's answer; anything else is a failed read, never an empty project. */
export function readCodevalancheStudioPagesBoardRows(value: unknown, workspaceId: string): CodevalancheStudioPagesBoardRows | null {
  if (!value || typeof value !== "object" || !("workspaceId" in value) || value.workspaceId !== workspaceId
    || !("pages" in value) || !Array.isArray(value.pages) || !("boards" in value) || !Array.isArray(value.boards)) return null
  const changedAt: Record<string, string> = {}
  const createdAt: Record<string, string> = {}
  for (const row of value.pages) {
    if (typeof row?.pageId === "string" && typeof row.createdAt === "string") createdAt[row.pageId] = row.createdAt
    const at = row?.updatedAt ?? row?.createdAt
    if (typeof row?.pageId === "string" && typeof at === "string") changedAt[row.pageId] = at
  }
  return { createdAt, documents: recordedFiles("documents" in value ? value.documents : null), pages: readPublishedPages(value.pages), boards: readBoards(value.boards), damagedBoards: readDamagedBoards(value.boards), damagedPages: readDamagedPages(value.pages), changedAt }
}

const timeOf = (at: string | null) => (at && Date.parse(at)) || 0

/** The last changed first. A page that sits on a board is shown by its board, as in the conversation. */
export function listCodevalancheStudioPagesBoard(
  projects: readonly { readonly id: string; readonly name: string; readonly rootDir?: string }[], rowsOf: ReadonlyMap<string, CodevalancheStudioPagesBoardRows>,
): CodevalancheStudioPageOrBoard[] {
  return nameCodevalancheStudioSameNamedProjects(projects).flatMap((project): CodevalancheStudioPageOrBoard[] => {
    const rows = rowsOf.get(project.id)
    if (!rows) return []
    const base = { workspaceId: project.id, projectName: project.name }
    const onBoards = new Set(rows.boards.flatMap(board => board.frames.map(frame => frame.pageId)))
    return [
      ...(rows.documents ?? []).map(file => {
        const title = file.path.split("/").pop()!
        return {
          ...base, kind: artifactKind(file.path) === "image" ? "image" as const : "pdf" as const,
          file, title, searchText: title, key: JSON.stringify([project.id, "file", workspaceArtifactRecordKey(file)]),
          changedAt: file.createdAt || file.modifiedAt, createdAt: file.createdAt, conversationId: file.conversationId,
        }
      }),
      // The store keeps no date on a board: its newest page says when it last changed.
      ...rows.boards.map(board => ({
        ...base, kind: "board" as const, board, key: `${project.id}:board:${board.boardId}`, title: board.title,
        changedAt: board.frames.map(frame => rows.changedAt[frame.pageId] ?? null).sort((a, b) => timeOf(b) - timeOf(a))[0] ?? null,
        conversationId: board.createdBy?.conversationId ?? null,
        searchText: [board.title, ...board.frames.map(frame => frame.name)].join(" "),
      })),
      ...rows.damagedBoards.map(board => ({
        ...base, kind: "damagedBoard" as const, key: `${project.id}:board:${board.boardId}`, title: board.title ?? "",
        changedAt: null, conversationId: null, searchText: board.title ?? "",
      })),
      ...rows.damagedPages.map(page => ({
        ...base, kind: "damagedPage" as const, key: `${project.id}:page:${page.pageId}`, title: page.title ?? "",
        changedAt: null, conversationId: null, searchText: page.title ?? "",
      })),
      ...rows.pages.filter(page => !onBoards.has(page.pageId)).map(page => ({
        ...base, kind: "page" as const, page, key: `${project.id}:page:${page.pageId}`, title: page.title,
        createdAt: rows.createdAt?.[page.pageId], changedAt: rows.changedAt[page.pageId] ?? null, conversationId: page.createdBy?.conversationId ?? null, searchText: page.title,
      })),
    ]
  }).sort((a, b) => timeOf(b.changedAt) - timeOf(a.changedAt) || a.title.localeCompare(b.title))
}

/** The saved videos of the same projects, among their pages, the last changed first. */
export function addCodevalancheStudioVideos(
  items: readonly CodevalancheStudioPageOrBoard[], projects: readonly { readonly id: string; readonly name: string; readonly rootDir?: string }[], videos: readonly ShelfVideo[],
): readonly CodevalancheStudioPageOrBoard[] {
  if (!videos.length) return items
  const names = new Map(nameCodevalancheStudioSameNamedProjects(projects).map(project => [project.id, project.name]))
  return [...items, ...videos.map(video => ({
    kind: "video" as const, video, key: JSON.stringify([video.workspaceId, "video", video.conversationId, video.id]), workspaceId: video.workspaceId,
    projectName: names.get(video.workspaceId) ?? "", title: video.name, searchText: video.name,
    changedAt: new Date(video.updatedAt).toISOString(), conversationId: isDraftWorkspaceConversationId(video.conversationId) ? null : video.conversationId,
  }))].sort((a, b) => timeOf(b.changedAt) - timeOf(a.changedAt) || a.title.localeCompare(b.title))
}

export const codevalancheStudioPagesBoardType = (item: CodevalancheStudioPageOrBoard): PagesFilter =>
  "file" in item || item.kind === "video" ? item.kind : "page"

/** Every word must be found, in the title, a board's pages or the project's name. */
export function filterCodevalancheStudioPagesBoard(
  items: readonly CodevalancheStudioPageOrBoard[], input: { projectId: string | null; search: string; kind?: PagesFilter },
): CodevalancheStudioPageOrBoard[] {
  const terms = input.search.toLocaleLowerCase().split(/\s+/u).filter(Boolean)
  return items.filter(item => {
    if (input.projectId && item.workspaceId !== input.projectId) return false
    const type = codevalancheStudioPagesBoardType(item)
    if (input.kind && input.kind !== "all" && type !== input.kind) return false
    const text = `${item.searchText} ${item.projectName}`.toLocaleLowerCase()
    return terms.every(term => text.includes(term))
  })
}

/** A page opens beside the conversation that made it while that one is still in the lists; otherwise its project decides. */
export function resolveCodevalancheStudioPageConversation(
  conversationId: string | null, known: readonly { readonly id: string; readonly archived?: boolean | null }[] | null,
): string | null {
  return known?.some(conversation => conversation.id === conversationId && !conversation.archived) ? conversationId : null
}

const MAX_PROJECT_CHIPS = 6

/** Keep the active filter even when another project overtakes it during a refresh. */
export function listCodevalancheStudioPagesBoardProjects(items: readonly CodevalancheStudioPageOrBoard[], chosenProject = ""): { id: string; name: string; count: number }[] {
  const projects = new Map<string, { id: string; name: string; count: number }>()
  for (const item of items) {
    const project = projects.get(item.workspaceId) ?? { id: item.workspaceId, name: item.projectName, count: 0 }
    project.count++
    projects.set(item.workspaceId, project)
  }
  const chips = [...projects.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, MAX_PROJECT_CHIPS)
  const chosen = projects.get(chosenProject)
  if (chosen && !chips.includes(chosen)) chips[MAX_PROJECT_CHIPS - 1] = chosen
  return chips
}
