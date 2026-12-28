import { routeProgress, type RouteRules, type RouteSave } from "../routeProgress.ts"
import { finished, levels, makeLine, replay, travel, type RailLine, type RailTrack, type Train } from "./rail.ts"

type ExpressProgress = RouteSave<"express-1", RailTrack>
export const expressRules: RouteRules<"express-1", RailTrack, RailLine, Train> = {
  version: "express-1", levels, stage: makeLine, replay, finished,
  advance: (line, train, track) => travel(line.stops, train, track),
}
export const expressBook = routeProgress(expressRules)
