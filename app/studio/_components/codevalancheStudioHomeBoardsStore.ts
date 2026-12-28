import { useSyncExternalStore } from "react"

/** The slot above the conversation hosts the active board or a recovery action. */
export const CODEVALANCHE_STUDIO_BOARD_SLOT_ID = "codevalanche-studio-board-slot"

/**
 * Which board covers the main area and which project owns the sidebar, while
 * the "Bara nouă" switch is on. Per window and gone with it: the conversation
 * under the board stays the app's own selection.
 */
export type CodevalancheStudioHomeBoard = "projects" | "conversations" | "pages" | "open" | "arcade" | "automations"
export type CodevalancheStudioHomeBoardsState = {
  readonly board: CodevalancheStudioHomeBoard | null
  readonly projectId: string | null
}

const SESSION_KEY = "codevalanche-studio:home-boards:v1"
const EMPTY: CodevalancheStudioHomeBoardsState = { board: null, projectId: null }

let current: CodevalancheStudioHomeBoardsState | null = null
// Local to this window and only until the covered conversation is revealed.
let closedProjectId: string | null = null
let boardSelectionSearch: string | null = null
const listeners = new Set<() => void>()

function read(): CodevalancheStudioHomeBoardsState {
  if (current) return current
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(SESSION_KEY) ?? "null") as { board?: string; projectId?: unknown } | null
    current = {
      // Missions became Projects (11 Nov 2026): a window that had the old Missions board open gets Projects.
      board: parsed?.board === "missions" ? "projects"
        : parsed?.board === "projects" || parsed?.board === "conversations" || parsed?.board === "pages" || parsed?.board === "open" || parsed?.board === "arcade" || parsed?.board === "automations" ? parsed.board : null,
      projectId: typeof parsed?.projectId === "string" ? parsed.projectId : null,
    }
    if (current.board) boardSelectionSearch = window.location.search
  } catch { current = EMPTY }
  return current
}

function write(next: CodevalancheStudioHomeBoardsState) {
  const previous = read()
  if (previous.board === next.board && previous.projectId === next.projectId) return
  if (!next.board) closedProjectId = null
  current = next
  try { window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(next)) } catch { /* This window still holds it. */ }
  for (const listener of listeners) listener()
}

/** Counts the presses that ask for a board, so a board already on screen can go back to its first page. */
const presses = new Map<CodevalancheStudioHomeBoard, number>()

export const showCodevalancheStudioHomeBoard = (board: CodevalancheStudioHomeBoard) => {
  presses.set(board, (presses.get(board) ?? 0) + 1)
  if (read().board === board) for (const listener of listeners) listener()
  returnToCodevalancheStudioHomeBoard(board)
}
/** Brings a board back where it was left, without asking for its first page. */
export const returnToCodevalancheStudioHomeBoard = (board: CodevalancheStudioHomeBoard) => {
  // Keep the route this gesture covered. Its late props must not reopen the
  // project; a subsequent explicit route is a new navigation and still wins.
  boardSelectionSearch = window.location.search
  write({ board, projectId: null })
}
export const closeCodevalancheStudioHomeBoard = () => write({ ...read(), board: null })
export const openCodevalancheStudioBoardProject = (projectId: string) => write({ board: null, projectId })
export const leaveCodevalancheStudioBoardProject = () => write({ ...read(), projectId: null })
/**
 * A search result was opened (Neon S2, 24 Nov 2026). Its chat may already be the selected one, so no selection change
 * will close the board: close it here, and with the new bar give the sidebar to the result's project (null: none).
 */
export const revealCodevalancheStudioSearchResult = (projectId: string | null, newBarEnabled: boolean) =>
  write(newBarEnabled ? { board: null, projectId } : { ...read(), board: null })
/**
 * A "start a task" gesture shows where the task starts, even when that place
 * is already the selection under the board (1.1.74.2: the Tasks board's
 * "Start your first task" changed the address to the Tasks home it already
 * held, so no selection change closed the board and nothing moved on screen).
 */
export const revealCodevalancheStudioTaskStart = (projectId: string | null) => write({ board: null, projectId })

let lastSelection: string | null = null

/** Reveal a changed route unless its late props belong underneath the current board. Kept across sidebar remounts. */
export function noteCodevalancheStudioBoardSelection(selection: string): boolean {
  const moved = lastSelection !== null && lastSelection !== selection
  lastSelection = selection
  return moved && !(read().board && boardSelectionSearch === window.location.search)
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function setCodevalancheStudioLastClosedProject(workspaceId: string | null) {
  if (closedProjectId === workspaceId || !read().board) return
  closedProjectId = workspaceId
  for (const listener of listeners) listener()
}

export function useCodevalancheStudioClosedProject(workspaceId: string | null): boolean {
  return useSyncExternalStore(subscribe, () => workspaceId !== null && closedProjectId === workspaceId, () => false)
}

export function useCodevalancheStudioHomeBoards(): CodevalancheStudioHomeBoardsState {
  return useSyncExternalStore(subscribe, read, () => EMPTY)
}

export function useCodevalancheStudioHomeBoardPresses(board: CodevalancheStudioHomeBoard): number {
  return useSyncExternalStore(subscribe, () => presses.get(board) ?? 0, () => 0)
}
