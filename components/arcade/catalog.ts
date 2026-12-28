import { lazy } from "react"
import type { ArcadeTitleId } from "./api.ts"

export const games = {
  bloomfall: lazy(() => import("./bloomfall/index")),
  bubbles: lazy(() => import("./games/bubbles/index")),
  blocks: lazy(() => import("./games/blocks/index")),
  reef: lazy(() => import("./games/reef/index")),
  dice: lazy(() => import("./games/dice/index")),
  supernova: lazy(() => import("./games/supernova/index")),
  merge: lazy(() => import("./games/merge/index")),
  express: lazy(() => import("./games/express/index")),
  golf: lazy(() => import("./games/golf/index")),
  post: lazy(() => import("./games/post/index")),
  poles: lazy(() => import("./games/poles/index")),
  memory: lazy(() => import("./games/memory/index")),
}
export const order = Object.keys(games) as ArcadeTitleId[]
export function cover(id:ArcadeTitleId) {
  const local=(window as Window & {__arcadeCovers?:Record<string,string>}).__arcadeCovers
  return local?.[id] ?? "/arcade/"+id+"/cover.svg"
}
/** Real pictures of the game while it is played. Asked for only by the game's own page. */
export const shots = (id:ArcadeTitleId) => [1,2].map(n => "/arcade/"+id+"/"+n+".webp")
