import type { CraftedGame, CraftedCampaign } from "../contracts/v2.ts"
import { GameError } from "../contracts/v1.ts"
import { exportHtml } from "./v1.ts"
import { compileGameV2, solveV2 } from "./v2.ts"
import { offlineDocument } from "./offline.ts"

export function exportHtmlV2(game:CraftedCampaign,locale="en",targetScore=0):string {
  const model=compileGameV2(game)
  const spec=model.game
  if(!Number.isSafeInteger(targetScore)||targetScore<0) throw new GameError("rules")
  if(targetScore) {
    const peak=spec.levels.reduce((sum,level,i)=>
      sum+(500+10*(level.turns-solveV2(spec,i)!.length))*spec.difficulty,0)
    if(targetScore>peak) throw new GameError("rules")
  }
  return offlineDocument(model,locale,targetScore)
}
export function exportAnyHtml(game:CraftedGame,locale="en",targetScore=0):string {
  return game?.version===2 ? exportHtmlV2(game,locale,targetScore) : exportHtml(game,locale,targetScore)
}
