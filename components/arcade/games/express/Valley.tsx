import "../../art-palette.css"
import { useId, type ReactNode } from "react"
import type { RailTrack } from "./rail.ts"
import s from "./express.module.css"

function Station({ y, color }: { y: number; color: string }) {
  return <g transform={`translate(303 ${y})`} stroke="var(--arc-art-magenta-8)" strokeWidth="2" strokeLinejoin="round">
    <path d="M-26 0v-27h51V0Z" fill="var(--arc-art-red-15)"/>
    <path d="M-16-26v-14h7v14" fill="var(--arc-art-magenta-19)"/>
    <path d="M-31-26l9-10h43l10 10Z" fill={color}/>
    <path d="M-30-26h60" stroke="var(--arc-art-yellow-56)"/>
    <path d="M-12 0v-32L0-44l12 12V0" fill="var(--arc-art-orange-26)"/>
    <path d="M-16-31L0-47l16 16" stroke="var(--arc-art-magenta-12)" strokeWidth="6"/>
    <path d="M-16-32L0-48l16 16" stroke="var(--arc-art-yellow-58)" strokeWidth="3"/>
    <circle cy="-29" r="6" fill="var(--arc-art-yellow-67)"/>
    <path d="M0-33v4l3 1" strokeWidth="1.5" fill="none"/>
    <path d="M-5 0v-17H5V0M-22-9v-10h6v10Zm38 0v-10h6v10Z" fill="var(--arc-art-yellow-23)"/>
    <path d="M-34-1h68" strokeWidth="4"/>
  </g>
}

function TrackBed({ high }: { high: boolean }) {
  const d = high ? "M-3 137H84C145 137 151 91 250 91H364" : "M-3 137H84C145 137 151 179 250 179H364"
  return <g fill="none">
    <path d={d} stroke="var(--arc-art-magenta-1)" strokeWidth="13"/>
    <path d={d} stroke="var(--arc-art-red-13)" strokeWidth="8"/>
    <path d={d} stroke="var(--arc-art-orange-31)" strokeWidth="10" strokeDasharray="3 7"/>
    {[-3, 3].map(dy => <path key={dy} d={d} stroke="var(--arc-art-yellow-52)" strokeWidth="1.5" transform={`translate(0 ${dy})`}/>)}
  </g>
}

function MountainScene({ level }: { level: number }) {
  const id = useId()
  const sky = [["var(--arc-art-violet-30)","var(--arc-art-red-38)","var(--arc-art-amber-46)"],["var(--arc-art-indigo-21)","var(--arc-art-violet-44)","var(--arc-art-orange-39)"],["var(--arc-art-blue-20)","var(--arc-art-teal-11)","var(--arc-art-yellow-29)"]][Math.floor((level - 1) / 4)]!
  return <svg viewBox="0 0 360 215" aria-hidden="true">
    <defs>
      <linearGradient id={id} x2="0" y2="1">
        <stop stopColor={sky[0]}/><stop offset=".45" stopColor={sky[1]}/><stop offset=".76" stopColor={sky[2]}/>
      </linearGradient>
      <path id={id+"p"} d="M0 0l-7 19h4l-7 12h5l-8 14h26L5 31h5L3 19h4Z"/>
    </defs>
    <path d="M0 0h360v215H0z" fill={`url(#${id})`}/>
    <circle cx="185" cy="73" r="59" fill="var(--arc-art-amber-53)" opacity=".12"/>
    <circle cx="185" cy="73" r="45" fill="var(--arc-art-amber-51)" opacity=".28"/>
    <circle cx="185" cy="73" r="34" fill="var(--arc-art-yellow-45)"/>
    <path d="M104 79h84m9 0h12m-48-9h-41m86-15h58M82 40h48m-103 7h65" stroke="var(--arc-art-amber-56)" opacity=".55" strokeLinecap="round" strokeWidth="2"/>
    {Array.from({ length: 28 }, (_, i) => <circle key={i} cx={(i*73+16)%357} cy={(i*7+18)%59} r={i%4 === 0 ? 1.15 : .65} fill="var(--arc-art-yellow-84)"/>)}
    <path fill="var(--arc-art-rose-24)" d="M0 55l45 34 44-28 72 44 31-18 17 5 40-47 34 40 77-56v186H0Z"/>
    <path fill="var(--arc-art-amber-49)" d="M221 78l28-33 20 24-19-11-3 10-4-8Z"/>
    <path fill="var(--arc-art-magenta-22)" d="M0 63l46 39 28-14 68 43 48-15 35 15 58-43 77-22v149H0Z"/>
    <path fill="var(--arc-art-violet-25)" d="M0 88l122 73 58-16 51 24 129-61v107H0Z"/>
    {[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17].map(i =>
      <use key={i} href={"#"+id+"p"} fill="var(--arc-art-violet-21)" transform={`translate(${i*22-6} ${124+Math.sin(i*.55)*25}) scale(${.7+i%4*.19})`}/>)}
    <g stroke="var(--arc-art-rose-3)" strokeWidth="6">
      {[141,126,108,97,95,95,95,95,95,95].map((y,i) => <g key={i} transform={`translate(${92+i*31},${y})`}>
        <path d="M0 0v127M0 7l31 33m0-45L0 40" fill="none"/>
        <path d="M-1 0v88" stroke="var(--arc-art-red-18)" strokeWidth="2"/>
      </g>)}
    </g>
    <path d="M0 140h87l59 75H0zm360 44h-94l-28 31h122Z" fill="var(--arc-art-violet-15)"/>
    <Station y={85} color="var(--arc-art-red-33)"/><Station y={173} color="var(--arc-art-jade-11)"/>
    <TrackBed high/><TrackBed high={false}/>
    {[[123,111],[149,98],[175,83],[201,74],[227,70],[172,136],[204,151]].map(([x,y],i) =>
      <g key={i} transform={`translate(${x} ${y})`}>
        <circle r="11" fill="var(--arc-art-yellow-19)" opacity=".24"/>
        <path d="M0-9l7 7-7 11-7-11Z" fill={i<5 ? "var(--arc-art-amber-16)" : "var(--arc-art-teal-19)"} stroke="var(--arc-art-rose-5)" strokeWidth="1.5"/>
        <path d="M0-8v15L-6-2Z" fill="var(--arc-art-yellow-88)"/><path d="M-6-2H6L0-8Z" fill="var(--arc-art-gray-2)" opacity=".68"/>
      </g>)}
    {[[-1,136,2],[24,169,1.3],[43,187,1],[353,129,2],[327,177,1],[296,188,.8]].map(([x,y,z],i) =>
      <use key={i} href={"#"+id+"p"} fill="var(--arc-art-violet-12)" transform={`translate(${x} ${y}) scale(${z})`}/>)}
    <path d="M0 206q90 0 147-6t213 7v9H0Z" fill="var(--arc-art-violet-12)"/>
  </svg>
}

export function Valley({ avatar, level, trip, last, fuel, segment }: {
  avatar: ReactNode; level: number; trip: number; last?: RailTrack; fuel: string; segment: string
}) {
  return <div className={s.valley}>
    <MountainScene level={level}/>
    <div className={s.signs}><span>{segment}</span><span>{fuel}</span></div>
    <div key={trip} className={s.engine} data-rail={trip ? last : undefined} aria-hidden="true">
      <svg viewBox="0 0 106 86">
        <g fill="var(--arc-art-yellow-81)" opacity=".86">
          <circle cx="77" cy="23" r="4"/><circle cx="71" cy="14" r="6"/><circle cx="61" cy="9" r="7"/><circle cx="53" cy="9" r="5"/>
        </g>
        <g stroke="var(--arc-art-magenta-3)" strokeWidth="2.5" strokeLinejoin="round">
          <rect x="7" y="12" width="48" height="55" rx="6" fill="var(--arc-art-red-9)"/>
          <rect x="12" y="17" width="38" height="39" rx="5" fill="var(--arc-art-violet-29)" stroke="var(--arc-art-amber-47)"/>
          <path d="M3 15Q4 7 11 7h38q9 0 10 8Z" fill="var(--arc-art-red-25)"/>
          <path d="M71 46V36l-3-7h17l-3 7v10" fill="var(--arc-art-rose-16)"/>
          <path d="M55 43h28q9 0 9 10v12H55Z" fill="var(--arc-art-teal-9)"/>
          <path d="M61 45v18m18-18v18" stroke="var(--arc-art-amber-37)" strokeWidth="4"/>
          <path d="M5 63h88l9 13H78L5 69Z" fill="var(--arc-art-red-24)"/>
          <path d="M7 62h87" stroke="var(--arc-art-yellow-18)" strokeWidth="4"/>
          <circle cx="92" cy="52" r="6" fill="var(--arc-art-yellow-57)"/>
          {[21,48,76].map(x => <g key={x}>
            <circle cx={x} cy="73" r="10" fill="var(--arc-art-rose-19)"/><circle cx={x} cy="73" r="6" fill="var(--arc-art-amber-18)"/>
          </g>)}
          <path d="M21 73h55" stroke="var(--arc-art-yellow-49)" strokeWidth="3" strokeLinecap="round"/>
        </g>
      </svg>
      <div className={s.driver}>{avatar}</div>
    </div>
  </div>
}
