import type { ArcadeStage } from "../../api.ts"
import { gameCopy } from "../../gameLocale.ts"
import { RouteGame } from "../RouteGame.tsx"
import { Airfield } from "./Airfield"
import { strings } from "./copy.ts"
import { postBook, postRules } from "./progress.ts"
import { lanes, type PostLane } from "./sky.ts"
import s from "./post.module.css"

function choose(key: string): PostLane | undefined {
  if (key === "ArrowLeft") return 0
  if (key === "ArrowUp") return 1
  if (key === "ArrowRight") return 2
  return lanes.find(lane => key === String(lane + 1))
}

export default function PostGame(props: ArcadeStage) {
  const { companion, locale } = props
  const l = gameCopy(locale, strings)
  return <RouteGame key={props.storageKey} props={props} rules={postRules} book={postBook} copy={l} extraRule={l.scoring}
    css={s} choose={choose}>
    {({ stage, round, moves, done, play }) => <>
      <div className={s.stats} aria-live="polite">
        <span>{l.mailCount} <b>{round.delivered}/{stage.goal}</b></span>
        <span>{l.flights} <b>{stage.rows.length-moves.length}</b></span>
        <span>» {l.turbo} <b>{round.boost}</b></span>
      </div>
      <Airfield avatar={companion.avatar} flight={round} sky={stage} play={play} copy={l} done={done}/>
      {!done && <div className={s.hint} aria-live="polite">
        <b>{companion.name}</b> · {moves.length === 0 ? l.pick :
          stage.rows[moves.length-1]![moves[moves.length-1]!] === "boost" ? l.charged :
          !round.streak ? l.broken :
          round.streak === 1 ? l.first :
          !round.boost && stage.rows[moves.length]?.includes("boost") ? l.refill :
          l.streak.replace("{n}", String((round.streak-1)*15))}
      </div>}
    </>}
  </RouteGame>
}
