import { routeProgress, type RouteRules, type RouteSave } from "../routeProgress.ts"
import { finished, fly, levels, makeSky, replay, type PostFlight, type PostLane, type PostSky } from "./sky.ts"

type PostProgress = RouteSave<"post-1", PostLane>
export const postRules: RouteRules<"post-1", PostLane, PostSky, PostFlight> = {
  version: "post-1", levels, stage: makeSky, replay, finished, advance: fly,
}
export const postBook = routeProgress(postRules)
