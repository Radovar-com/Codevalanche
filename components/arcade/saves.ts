import type { ArcadeStage } from "./api.ts"

type SaveSlot = ArcadeStage["saves"]

/** How long what the person did lasts: on this computer, or only while this window is open. */
export type Keeping = "kept" | "session"

/** The host tells the person when a slot cannot be read or written (SaveNotice), so a game only needs the outcome. */
export function readSave(saves: SaveSlot): string | null {
  try {
    return saves.read()
  } catch {
    return null
  }
}

/** False means the round goes on, but only for as long as this window is open. */
export function writeSave(saves: SaveSlot, raw: string): boolean {
  try {
    saves.write(raw)
    return true
  } catch {
    return false
  }
}
