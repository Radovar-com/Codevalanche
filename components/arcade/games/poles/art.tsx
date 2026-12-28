import "../../art-palette.css"
import { useId } from "react"

export function Twilight({ chapter }: { chapter: number }) {
  const id = useId()
  const [sky, dusk, halo, ridge] = [
    ["var(--arc-art-indigo-4)", "var(--arc-art-violet-39)", "var(--arc-art-amber-34)", "var(--arc-art-violet-23)"],
    ["var(--arc-art-blue-3)", "var(--arc-art-blue-38)", "var(--arc-art-amber-57)", "var(--arc-art-blue-27)"],
    ["var(--arc-art-violet-2)", "var(--arc-art-rose-22)", "var(--arc-art-orange-30)", "var(--arc-art-magenta-15)"],
    ["var(--arc-art-blue-4)", "var(--arc-art-sky-27)", "var(--arc-art-jade-25)", "var(--arc-art-blue-25)"]
  ][chapter]
  return <svg viewBox="0 0 360 450" preserveAspectRatio="none" width="100%" height="100%" aria-hidden="true">
    <defs>
      <linearGradient id={id} x2="0" y2="1">
        <stop stopColor={sky}/><stop offset=".54" stopColor={dusk}/><stop offset=".82" stopColor="var(--arc-art-red-42)"/>
      </linearGradient>
      <linearGradient id={id+"h"} x2="0" y2="1">
        <stop stopColor={halo}/><stop offset="1" stopColor="var(--arc-art-orange-27)"/>
      </linearGradient>
      <path id={id+"p"} d="M0 0 -7 25 -4 24 -11 43 -6 42 -14 64H14L6 42 11 43 4 24 7 25Z"/>
    </defs>
    <path d="M0 0H360V450H0Z" fill={`url(#${id})`}/>
    {Array.from({ length: 60 }, (_, i) =>
      <circle key={i} cx={(i*79+14)%360} cy={(i*i*31+29)%262} r={i%4*.4+.45} opacity={.35+i%3*.2} fill="var(--arc-art-amber-63)"/>)}
    <path fill="var(--arc-art-yellow-51)" d="m19 112 1.8 5 3.2 1-3.2 1-1.8 5-1.8-5-3.2-1 3.2-1ZM332 62l1 4 3 1-3 1-1 4-1-4-3-1 3-1ZM101 40l1.5 4 4 1-4 1-1.5 4-1.5-4-4-1 4-1Z"/>
    {[128,111,93].map(r=><circle key={r} cx="221" cy="197" r={r} fill={r===93?`url(#${id}h)`:halo} opacity={r === 93 ? .85 : .08}/>)}
    <path fill="var(--arc-art-orange-42)" opacity=".29" d="M360 165 223 181H360M0 218l211-15L0 232M360 233l-186 12h186"/>
    <path fill={dusk} opacity=".82" d="M0 229 35 244 69 230 139 257 213 226 240 235 318 194 360 233V450H0Z"/>
    <path fill={ridge} d="M0 289 44 252 92 286 138 264 193 289 279 246 310 266 360 228V450H0Z"/>
    <path fill="var(--arc-art-indigo-7)" d="M0 292 69 328 158 306 264 337 319 294 360 276V450H0Z"/>
    {[[-1,249],[22,280],[58,302],[88,291],[108,301],[287,295],[314,286],[346,251],[360,236]].map(([x,y])=>
      <use key={x} href={"#"+id+"p"} x={x} y={y} fill="var(--arc-art-indigo-7)"/>)}
    <path fill="var(--arc-art-indigo-1)" d="m0 308 87 27 58-7 86 13 67-12 62-30v151H0Z"/>
  </svg>
}

function Mark({ moon, fill }: { moon: boolean; fill: string }) {
  return <path fill={fill} d={moon?"M54 39a13 13 0 1 0 15 16A14 14 0 0 1 54 39Z":"M50 34Q53 47 66 50Q53 53 50 66Q47 53 34 50Q47 47 50 34Z"}/>
}
export function Gate({ moon }: { moon: boolean }) {
  const color = moon ? "var(--arc-art-teal-27)" : "var(--arc-art-amber-36)"
  return <svg viewBox="0 0 100 100" aria-hidden="true">
    <circle cx="50" cy="50" r="41" fill={color} opacity=".16"/>
    <circle cx="50" cy="50" r="32" fill="none" stroke={color} strokeWidth="5" strokeDasharray="77 7 10 6"/>
    <g transform={moon ? "translate(-6 -1)" : "scale(1.13) translate(-5.75 -5.75)"}><Mark moon={moon} fill={color}/></g>
  </svg>
}

export function Spirit({ moon }: { moon: boolean }) {
  const id = useId()
  return <svg viewBox="0 0 100 100" aria-hidden="true">
    <defs>
      <linearGradient id={id} x2="0" y2="1">
        <stop stopColor={moon?"var(--arc-art-teal-49)":"var(--arc-art-yellow-79)"}/><stop offset=".38" stopColor={moon?"var(--arc-art-sky-47)":"var(--arc-art-amber-39)"}/>
        <stop offset="1" stopColor={moon?"var(--arc-art-blue-47)":"var(--arc-art-orange-17)"}/>
      </linearGradient>
    </defs>
    <ellipse cx="50" cy="91" rx="33" ry="5" fill="var(--arc-art-violet-1)" opacity=".5"/>
    <g fill={`url(#${id})`}>
      <path d={moon?"M15 49Q8 23 10 9L40 29H60L90 9Q93 24 85 49Z":"M16 50Q17 33 33 25Q42 18 37 4Q54 6 62 22L71 10Q83 19 82 44Z"}/>
      <path d="M10 61Q12 24 50 23Q88 24 90 61Q95 91 50 91Q5 91 10 61Z"/>
    </g>
    <path fill="none" stroke="white" opacity=".69" strokeLinecap="round" strokeWidth="3" d="M18 48Q21 37 31 34"/>
    <g transform="translate(15 5) scale(.67)"><Mark moon={moon} fill="var(--arc-art-gray-2)"/></g>
    {[31,69].map(x=><g key={x}>
      <ellipse cx={x} cy="57" rx="5.6" ry="6.3" fill="var(--arc-art-indigo-15)"/>
      <circle cx={x-1.6} cy="54.7" r="1.75" fill="white"/>
      <ellipse cx={x<50?24:76} cy="66" rx="5.5" ry="4" fill="var(--arc-art-red-32)" opacity=".75"/>
    </g>)}
    <path d="M46 63q4 7 8 0" fill="none" stroke="var(--arc-art-violet-9)" strokeLinecap="round" strokeWidth="2.6"/>
  </svg>
}

export function Special({ tile, unlocked }: { tile: string; unlocked: boolean }) {
  return <svg viewBox="0 0 40 40" aria-hidden="true">
    {tile==="*" ? <path d="m20 5 5 10 11 1-8 8 2 11-10-5-10 5 2-11-8-8 11-1Z" fill="var(--arc-art-yellow-2)" stroke="var(--arc-art-yellow-86)" strokeWidth="2"/>
      : tile==="o" ? <g stroke="var(--arc-art-magenta-28)" strokeWidth="2.6" fill="var(--arc-art-violet-13)">
        <ellipse cx="20" cy="20" rx="11" ry="15" transform="rotate(32 20 20)"/>
        <path d="M14 24C10 17 23 7 25 16S15 27 19 19" fill="none" strokeLinecap="round"/>
      </g> : unlocked ? <path d="M8 16h24M8 24h24" stroke="var(--arc-art-green-11)" strokeWidth="3"/>
        : <g stroke="var(--arc-art-orange-34)" strokeWidth="3" fill="var(--arc-art-magenta-10)"><rect x="10" y="17" width="20" height="15" rx="4"/><path d="M14 17V12a6 6 0 0 1 12 0v5M20 22v5" fill="none"/></g>}
  </svg>
}
