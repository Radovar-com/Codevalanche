import { Button } from "@/components/ui/button"
import type { ArcadeStage } from "../../api.ts"
import { gameCopy } from "../../gameLocale.ts"
import { RouteGame } from "../RouteGame.tsx"
import { strings } from "./copy.ts"
import { expressBook, expressRules } from "./progress.ts"
import { travel, type RailTrack } from "./rail.ts"
import { Valley } from "./Valley"
import s from "./express.module.css"

function choose(key: string): RailTrack | undefined {
  if (key === "ArrowUp" || key === "1") return 0
  if (key === "ArrowDown" || key === "2") return 1
}

export default function ExpressGame(props: ArcadeStage) {
  const { companion, locale } = props
  const l = gameCopy(locale, strings)
  return <RouteGame key={props.storageKey} props={props} rules={expressRules} book={expressBook} copy={l} extraRule={l.boarding}
    css={s} choose={choose}>
    {({ stage, round, moves, undone, done, play }) => <>
      <Valley avatar={companion.avatar} level={stage.level} trip={moves.length} last={undone ? undefined : moves[moves.length - 1]}
        segment={l.segment + " " + Math.min(moves.length+1, stage.stops.length) + "/" + stage.stops.length}
        fuel={l.fuel + " " + round.fuel + "/3"}/>
      <div className={s.manifest} aria-live="polite">
        <span>{l.delivered} <b>{round.delivered}/{stage.goal}</b></span>
        <span>{l.aboard} <b>↑{round.onboard[0]} ↓{round.onboard[1]}</b></span>
      </div>
      {!done && <>
        <div className={s.routes}>
          {([0,1] as const).map(track => {
            const stop = stage.stops[moves.length]!
            const next = travel(stage.stops, round, track)
            const queue = stop.arrivals[track].slice(0, 3 - round.onboard[track === 0 ? 1 : 0])
            return <Button variant="native" size="unstyled" type="button" key={track} disabled={!next} onClick={() => play(track)}>
              <strong>{track ? l.valley : l.peak} <b>{track ? "+20" : "+50"}</b></strong>
              <span>{l.fuelChange.replace("{n}", track ? "+1" : "−" + stop.cost)}</span>
              <span>{!next ? l.need :
                queue.length ? <>{l.board} <b>{queue.map(v => v ? "↓" : "↑").join(" ")}</b></> :
                l.empty}</span>
            </Button>
          })}
        </div>
        <div className={s.hint}><b>{companion.name}</b> · {round.fuel < stage.stops[moves.length]!.cost ?
          l.refuel :
          stage.stops[moves.length+1]?.cost === 2 ?
          l.upcoming :
          round.onboard.includes(3) ?
          l.triple :
          l.match}</div>
      </>}
    </>}
  </RouteGame>
}
