import { Button } from "@/components/ui/button"
import "../../art-palette.css"
import { useId, type ReactNode } from "react"
import { lanes, type PostLane, type PostFlight, type PostSky, type Tile } from "./sky.ts"
import type { strings } from "./copy.ts"
import s from "./post.module.css"

function Air({ level }: { level: number }) {
  const id = useId()
  const tone = Math.floor((level - 1) / 4)
  return <svg className={s.back} viewBox="0 0 360 316" aria-hidden="true">
    <defs>
      <linearGradient id={id} x2="0" y2="1">
        <stop stopColor={["var(--arc-art-blue-40)","var(--arc-art-indigo-37)","var(--arc-art-sky-23)"][tone]}/>
        <stop offset=".62" stopColor={["var(--arc-art-sky-45)","var(--arc-art-rose-37)","var(--arc-art-jade-17)"][tone]}/>
        <stop offset=".98" stopColor="var(--arc-art-yellow-73)"/>
      </linearGradient>
      <g id={id+"c"}>
        <path d="M0 49c-23-1-20-32 0-30C6-6 34-8 43 12q27-6 32 19c20-5 24 18 7 19Z" fill="var(--arc-art-blue-52)"/>
        <path d="M-11 38q-8-16 12-19C7-6 34-7 43 12q24-6 31 16-10-10-27 4C39 14 17 20 13 32Q0 28-11 38Z" fill="var(--arc-art-yellow-110)"/>
      </g>
    </defs>
    <path d="M0 0h360v316H0z" fill={`url(#${id})`}/>
    <g fill="var(--arc-art-gray-2)" opacity=".16"><path d="M0 260L64 0h64L0 284Zm0 35L169 0h14Zm316 21L360 49v267Z"/></g>
    <circle cx="27" cy="210" r="67" fill="var(--arc-art-yellow-41)" opacity=".24"/>
    <circle cx="27" cy="210" r="47" fill="var(--arc-art-yellow-42)"/>
    <g opacity=".84">
      {[[-34,41,.68],[304,29,.92],[90,81,.34],[220,66,.57],[-12,183,1],[259,176,.69],[147,214,.9]].map(([x,y,z],i) =>
        <use key={i} href={"#"+id+"c"} transform={`translate(${x} ${y}) scale(${z})`}/>)}
    </g>
    <path d="M0 253q40-22 75-13 39-39 97 15 33-27 88-15 33-40 100-39v115H0Z" fill="var(--arc-art-sky-43)"/>
    <path d="M0 251q86 5 148 29 81-13 124-9 24-36 88-44v89H0Z" fill="var(--arc-art-sky-33)"/>
    <g transform="translate(331 233)" fill="var(--arc-art-red-26)" stroke="var(--arc-art-blue-31)" strokeWidth="1.5">
      <path d="M-9 0l4-34h10L9 0Z" fill="var(--arc-art-amber-62)"/>
      <path d="M-8-8l1-8H7l1 8ZM-6-23l1-8H5l1 8Z" stroke="none"/>
      <path d="M-6-35v-8H6v8Z" fill="var(--arc-art-yellow-17)"/><path d="M-9-43l9-7 9 7ZM-9-34H9v2H-9Z"/>
    </g>
    {[[-49,223,1.3],[35,263,1.3],[216,254,1.24],[313,217,1.5],[-40,271,1.6],[123,282,1.31],[269,276,1.2]].map(([x,y,z],i) =>
      <use key={i} href={"#"+id+"c"} transform={`translate(${x} ${y}) scale(${z})`}/>)}
    <path d="M120 15v275M240 15v275" stroke="var(--arc-art-gray-2)" strokeWidth="2" opacity=".73" strokeDasharray="5 7"/>
  </svg>
}

function SymbolArt({ tile }: { tile: Tile }) {
  const gold = tile === "gold"
  return <svg viewBox="0 0 96 80" aria-hidden="true">
    {tile === "storm" ? <g stroke="var(--arc-art-indigo-28)" strokeWidth="3" strokeLinejoin="round">
      <path d="M23 56c-19 0-22-29-2-32 5-24 39-24 45-3 23-5 33 33 6 35Z" fill="var(--arc-art-indigo-38)"/>
      <path d="M12 43q-2-14 12-16c4-17 26-23 37-6Q36 15 33 35q-12-5-21 8" stroke="none" fill="var(--arc-art-indigo-43)"/>
      <path d="M46 39h14l-9 13h11L38 75l5-17H32Z" fill="var(--arc-art-yellow-15)"/>
      <path d="M19 61l-3 6m57-6-3 6" stroke="var(--arc-art-gray-2)" strokeLinecap="round"/>
    </g> : tile === "boost" ? <g stroke="var(--arc-art-blue-33)" strokeWidth="3">
      <circle cx="48" cy="40" r="32" fill="var(--arc-art-jade-24)"/><circle cx="48" cy="40" r="26" fill="var(--arc-art-sky-31)" stroke="none"/>
      <path d="M30 41l18-18 18 18m-36 14 18-18 18 18" stroke="var(--arc-art-lime-15)" fill="none" strokeWidth="7" strokeLinejoin="round"/>
    </g> : <g transform={gold ? "rotate(9 48 40)" : "rotate(-7 48 40)"} stroke={gold ? "var(--arc-art-orange-10)" : "var(--arc-art-blue-29)"} strokeWidth="3" strokeLinejoin="round">
      <rect x="10" y="13" width="76" height="55" rx="8" fill={gold ? "var(--arc-art-amber-23)" : "var(--arc-art-blue-51)"}/>
      <path d="M12 63l29-25h14l29 25q-2 5-7 5H19q-5 0-7-5Z" fill={gold ? "var(--arc-art-yellow-7)" : "var(--arc-art-yellow-93)"}/>
      <path d="M11 19q1-6 8-6h58q7 0 8 6L53 45q-5 4-10 0Z" fill={gold ? "var(--arc-art-yellow-30)" : "var(--arc-art-yellow-108)"}/>
      <path d="M19 18h58" stroke="var(--arc-art-gray-2)" strokeLinecap="round"/>
      <circle cx="48" cy="43" r="13" fill="var(--arc-art-red-21)" stroke="var(--arc-art-red-2)"/>
      <path d={gold ? "M48 33l3 6 7 1-5 5 1 7-6-4-6 4 1-7-5-5 7-1Z" : "M48 51l-7-7c-5-6 3-11 7-6 4-5 12 0 7 6Z"} stroke="none" fill={gold ? "var(--arc-art-yellow-61)" : "var(--arc-art-gray-2)"}/>
      {gold && <path d="M83 1l3 10 9 2-9 3-3 10-3-10-9-3 9-2ZM9 48l2 7 7 2-7 2-2 7-2-7-7-2 7-2Z" fill="var(--arc-art-yellow-102)" stroke="none"/>}
    </g>}
  </svg>
}

function Plane({ avatar, flight }: { avatar: ReactNode; flight: PostFlight }) {
  const { lane, moves } = flight
  const previous = moves[moves.length - 2] ?? 1
  return <div className={s.plane} data-lane={lane} data-from={previous - lane} aria-hidden="true">
    <div className={s.pilot}>{avatar}</div>
    <svg viewBox="0 0 134 94">
      <g stroke="var(--arc-art-blue-22)" strokeWidth="3" strokeLinejoin="round">
        <path d="M28 52L11 83m95-31 17 31" stroke="var(--arc-art-gray-2)" opacity=".76"/>
        <path d="M45 59l-4 18m48-18 4 18"/>
        <rect x="36" y="72" width="10" height="15" rx="5" fill="var(--arc-art-indigo-33)"/>
        <rect x="88" y="72" width="10" height="15" rx="5" fill="var(--arc-art-indigo-33)"/>
        <path d="M5 38q-7 1 1 12l18 11 43 5 43-5 18-11q8-11 1-12L67 43Z" fill="var(--arc-art-red-17)"/>
        <path d="M15 40l15 19 10 1-11-19m90-1-15 19-10 1 11-19" fill="var(--arc-art-yellow-80)" stroke="none"/>
        <path d="M5 38l62 5 62-5" fill="none" stroke="var(--arc-art-amber-24)" strokeWidth="2"/>
        <path d="M43 40q24 7 48 0l-4 21q-20 23-40 0Z" fill="var(--arc-art-amber-22)"/>
        <circle cx="67" cy="58" r="18" fill="var(--arc-art-red-19)"/>
        <g className={s.prop}>
          <path d="M67 58C41 23 25 43 67 58c26 35 42 15 0 0Z" fill="var(--arc-art-sky-53)"/>
        </g>
        <circle cx="67" cy="58" r="8" fill="var(--arc-art-yellow-5)"/>
      </g>
    </svg>
  </div>
}

export function Airfield({ sky, flight, avatar, play, copy, done }: {
  sky: PostSky; flight: PostFlight; avatar: ReactNode; play: (l: PostLane) => void; done: boolean
  copy: Record<keyof typeof strings, string>
}) {
  const i = flight.moves.length
  // Lane numbers match the plane's physical coordinates and arrow keys, even in RTL.
  return <div className={s.field} dir="ltr">
    <Air level={sky.level}/>
    {!done && sky.rows[i+1] && <span className={s.preview} dir="auto">{copy.next}</span>}
    {!done && lanes.map(l => {
      const now = sky.rows[i]![l]
      const next = sky.rows[i+1]?.[l]
      const jump = Math.abs(flight.lane-l) === 2
      const locked = jump && !flight.boost
      const label = (l+1) + " · " + copy[now] + (jump ? " " + copy.jump : "") +
        (next ? copy.preview.replace("{tile}", copy[next]) : "")
      return <Button variant="native" size="unstyled" type="button" className={s.lane} key={l} disabled={locked} aria-label={label} onClick={() => play(l)}>
        {next && <span className={s.future}><SymbolArt tile={next}/></span>}
        <span className={s.target} key={i}><SymbolArt tile={now}/></span>
        <b>{l+1}{jump && <em>{locked ? " ×" : " −1 »"}</em>}</b>
      </Button>
    })}
    {done && <div className={s.stamp}>
      <SymbolArt tile={flight.delivered === sky.goal ? "gold" : "storm"}/>
    </div>}
    <Plane key={i} avatar={avatar} flight={flight}/>
  </div>
}
