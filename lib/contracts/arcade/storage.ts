/** Synchronous access is scoped to the hydrated profile. Only flush confirms durability. */
export type ArcadeStorageIssue = "profile" | "unavailable" | "blocked" | "disconnected" | "quota" | "conflict" | "closed"

export class ArcadeStorageError extends Error {
  readonly code: ArcadeStorageIssue
  constructor(code: ArcadeStorageIssue) {
    super("Arcade storage: " + code)
    this.name = "ArcadeStorageError"
    this.code = code
  }
}

export type ArcadeStorageReporter = (error: ArcadeStorageError) => void

export interface ArcadeStorageAdapter {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  /** Drains in-flight and queued edits. Rejects on error, retaining unsaved values in memory. */
  flush(): Promise<void>
  /** Stops accepting edits immediately and attempts a final drain. Await flush before close when possible. */
  close(): void
  status(): "ready" | "pending" | ArcadeStorageIssue
}
