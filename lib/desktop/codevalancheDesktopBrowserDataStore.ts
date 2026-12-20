import type { CodevalancheDesktopBrowserHistoryOrigin } from "./codevalancheDesktopBrowserHistoryOrigin.ts"

export type CodevalancheDesktopBrowserHistoryEntry = {
  readonly workspaceId: string
  readonly url: string
  readonly title: string
  readonly visitedAt: string
  readonly visitCount: number
  /**
   * Who ever opened this page (owner, 12 Oct 2026): the person, the agent, or
   * both. Absent on entries written before it existed, which count as the
   * person's (see codevalancheDesktopBrowserHistoryOrigin.ts).
   */
  readonly openedBy?: readonly CodevalancheDesktopBrowserHistoryOrigin[]
}

type CodevalancheDesktopBrowserDownloadStatus = "saved" | "failed" | "cancelled"

export type CodevalancheDesktopBrowserDownloadEntry = {
  readonly id: string
  readonly workspaceId: string
  readonly origin: string
  readonly url: string
  readonly filename: string
  /** Absolute path the file was written to; empty until it is saved. */
  readonly savedPath: string
  readonly bytes: number | null
  readonly status: CodevalancheDesktopBrowserDownloadStatus
  /** Who allowed it: the settings mode, a remembered site answer, or a prompt. */
  readonly grantedBy: string
  readonly startedAt: string
  readonly completedAt: string | null
  readonly error: string | null
}
