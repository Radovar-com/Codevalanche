/**
 * f39: a conversation's terminal is still there after Codevalanche
 * restarts, with what it showed. The host lists a shell the previous run left
 * open as an ended session and replays its saved output; this decides which of
 * those come back as tabs here, and builds the tab.
 *
 * Only a shell this conversation owned (the owner record outlives the app), not
 * closed by the person, and not already a tab. Nothing is invented: the tab is
 * built from the host's record through the ordinary lifecycle and lands as
 * "Ended", so it takes no input and the surface replays its output.
 */
import type { CodevalancheDesktopPtyEndedSessionRecord } from "../../../lib/desktop/codevalancheDesktopPtyClient.ts"
import { CODEVALANCHE_DESKTOP_PTY_SHELL_LABELS, type CodevalancheDesktopPtySession } from "../../../lib/desktop/codevalancheDesktopPtyTypes.ts"
import {
  createCodevalancheDesktopPtySession,
  isCodevalancheDesktopPtyOwner,
  markCodevalancheDesktopPtySessionExited,
  markCodevalancheDesktopPtySessionStarting,
} from "../../../lib/desktop/codevalancheDesktopPtySessionModel.ts"

export function selectCodevalancheStudioRestorablePtySessions(input: {
  ended: readonly CodevalancheDesktopPtyEndedSessionRecord[]
  shownSessionIds: ReadonlySet<string>
  ownerOf: (sessionId: string) => string | null
  ownerKey: string | null
}): CodevalancheDesktopPtyEndedSessionRecord[] {
  if (input.ownerKey === null) return []
  return input.ended.filter((record) => record.closedByUser !== true
    && !input.shownSessionIds.has(record.sessionId)
    && input.ownerOf(record.sessionId) === input.ownerKey)
}

export function closedCodevalancheStudioPtySessionIds(ended: readonly CodevalancheDesktopPtyEndedSessionRecord[]): string[] {
  return ended.filter((session) => session.closedByUser === true).map((session) => session.sessionId)
}

export function restoreCodevalancheStudioEndedPtySession(
  record: CodevalancheDesktopPtyEndedSessionRecord,
): CodevalancheDesktopPtySession | null {
  if (!isCodevalancheDesktopPtyOwner(record.owner) || typeof record.shell !== "string") return null
  if (!Object.prototype.hasOwnProperty.call(CODEVALANCHE_DESKTOP_PTY_SHELL_LABELS, record.shell)) return null
  if (typeof record.startedAt !== "string" || typeof record.endedAt !== "string") return null
  try {
    const planned = createCodevalancheDesktopPtySession({
      sessionId: record.sessionId,
      workspaceRoot: record.workspaceRoot ?? "",
      cwd: record.cwd ?? "",
      shell: record.shell,
      owner: record.owner,
      createdAt: record.startedAt,
    })
    return markCodevalancheDesktopPtySessionExited(markCodevalancheDesktopPtySessionStarting(planned), {
      exitCode: record.exitCode ?? null,
      endedAt: record.endedAt,
    })
  } catch {
    return null
  }
}
