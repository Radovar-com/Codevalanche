import type { ReactNode } from "react"

export const arcadeIds = ["bloomfall","reef","dice","supernova","merge","express","golf","post","memory","poles","bubbles","blocks"] as const
export type ArcadeTitleId = typeof arcadeIds[number]

export type ArcadeStage = {
  /** Full Studio locale, including the Chinese script subtags. Host owns the window bar, audio, scoring and companion. */
  locale: string
  /** Pause controls, animation and timers when off screen or user returns to work. */
  paused: boolean
  /** Stable base for local storage, already unique to this profile and game. */
  storageKey: string
  /** Synchronous snapshot for this game only. Host owns persistence, profile and version. */
  saves: { read(): string | null; write(raw: string): void }
  companion: { name: string; avatar: ReactNode }
  onMood?: (mood:"thinking"|"happy")=>void
  sound: (event: "pop" | "spark" | "win" | "move" | "star" | "invalid") => void
  /** Once per completed attempt. Nonnegative integer score, larger is better. */
  onResult: (result: { score: number; level: number; won: boolean; mode?: "campaign" | "daily"; challenge?: string; replay?: string }) => void
}
