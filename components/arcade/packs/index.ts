import type { ArcadeTitleId } from "../api.ts"
import { contentPack } from "./pack.ts"

export type ArcadePack = {
  id: string
  gameId: ArcadeTitleId | "all"
  title: string
  bytes: number
  installed(): Promise<boolean>
  install(signal?: AbortSignal): Promise<void>
  remove(): Promise<void>
  read(): Promise<Blob | null>
}

// The host supplies only the location. Trust metadata ships with the app.
// An empty location still allows offline playback, status and removal.
export function orbitPack(url: string): ArcadePack {
  return contentPack({
    id: "orbita",
    gameId: "all",
    title: "Orbita",
    bytes: 434589,
    format: "mp3",
    sha256: "879c9c79b9bb507a86e0f71960fe99bbc0936bc4f6ddbdef0cce155dbe609a11",
  }, url)
}
