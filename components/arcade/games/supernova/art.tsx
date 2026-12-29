import "../../art-palette.css"
import { memo, useId } from "react"
import type { Planet } from "./engine.ts"

export const Nebula = memo(function Nebula({planets}:{planets:Planet[]}) {
  const uid=useId()
  const fill=(id:string)=>"url(#"+uid+id+")"
  return <g>
    <defs>
      <linearGradient id={uid+"sky"} x2=".28" y2="1">
        <stop stopColor="var(--arc-art-indigo-2)"/><stop offset=".54" stopColor="var(--arc-art-indigo-24)"/>
        <stop offset=".9" stopColor="var(--arc-art-magenta-25)"/><stop offset="1" stopColor="var(--arc-art-rose-33)"/>
      </linearGradient>
      <radialGradient id={uid+"haze"}>
        <stop stopColor="var(--arc-art-rose-29)" stopOpacity=".5"/><stop offset="1" stopColor="var(--arc-art-rose-28)" stopOpacity="0"/>
      </radialGradient>
      <radialGradient id={uid+"gas"} cx="28%" cy="20%" r="80%">
        <stop stopColor="var(--arc-art-yellow-99)"/><stop offset=".38" stopColor="var(--arc-art-orange-29)"/>
        <stop offset=".65" stopColor="var(--arc-art-rose-26)"/><stop offset="1" stopColor="var(--arc-art-violet-33)"/>
      </radialGradient>
      <linearGradient id={uid+"cloud"} x2="0" y2="1">
        <stop stopColor="var(--arc-art-violet-49)"/><stop offset="1" stopColor="var(--arc-art-indigo-29)"/>
      </linearGradient>
      <linearGradient id={uid+"ice"} x2=".8" y2="1">
        <stop stopColor="var(--arc-art-teal-28)"/><stop offset=".32" stopColor="var(--arc-art-blue-46)"/>
        <stop offset=".65" stopColor="var(--arc-art-violet-26)"/><stop offset="1" stopColor="var(--arc-art-indigo-6)"/>
      </linearGradient>
    </defs>
    <rect width="320" height="258" fill={fill("sky")}/>
    <ellipse cx="198" cy="147" rx={240} ry="85" transform="rotate(-30 198 147)" fill={fill("haze")}/>
    <path d="M-25 210Q53 158 130 127Q240 84 342 -6Q271 83 178 130Q39 178 -25 224" fill="var(--arc-art-violet-64)" opacity=".09"/>
    {Array.from({length:138},(_,i)=><circle key={i} cx={(i*71+i*i*23)%323} cy={(i*67+i*i*19)%241}
      r={i%4*.19+.28} opacity={.35+i%6*.1} fill="var(--arc-art-blue-54)"/>)}
    {[[51,22],[301,98],[147,82],[40,194],[245,125],[100,137],[218,18]].map(([x,y])=>
      <path key={x} transform={`translate(${x} ${y})`} d="M-3 0L-.6 -.6L0 -4L.6 -.6L3 0L.6 .6L0 4L-.6 .6Z" fill="var(--arc-art-indigo-47)"/>)}
    <g transform="translate(270 48) rotate(-23)" opacity=".8">
      <circle r="24" fill={fill("ice")}/>
      <path d="M-23 -7Q0 0 23 -6M-19 -13Q-5 -9 14 -14" stroke="var(--arc-art-indigo-45)" opacity=".42" strokeWidth="3" fill="none"/>
      <path d="M-23 -6C-76 -1 -26 9 0 8S76 0 23 -6" stroke="var(--arc-art-violet-63)" strokeWidth="3" fill="none"/>
      <path d="M-23 -4C-62 0 -29 5 0 5S62 0 23 -4" stroke="var(--arc-art-yellow-65)" fill="none"/>
    </g>
    <g stroke="var(--arc-art-violet-60)" strokeWidth="1">
      <path d="M-2 208Q13 198 25 216Q44 207 55 226Q71 210 89 224Q110 201 138 234L219 245Q232 211 253 222Q269 208 282 214Q291 192 306 202Q318 181 326 183V260H-2Z" fill={fill("cloud")}/>
      <path d="M-2 219Q16 215 26 234Q47 215 68 239Q88 225 106 244L219 254Q233 227 260 239Q271 215 303 224Q310 211 325 209V261H-2Z" fill="var(--arc-art-violet-31)" stroke="var(--arc-art-violet-42)"/>
      <path d="M-2 239Q23 226 41 249Q64 238 81 258H247Q262 234 286 244Q295 228 325 233V261H-2Z" fill="var(--arc-art-indigo-18)" stroke="none"/>
    </g>
    {planets.map(({x,y,radius:r})=><g key={x} transform={`translate(${x} ${y}) rotate(19) scale(${r/20})`}>
      <circle r="20" fill={fill("gas")} stroke="var(--arc-art-amber-52)" strokeWidth="2"/>
      <path d="M-18 -6Q5 3 19 -6M-17 7Q5 14 18 5" stroke="var(--arc-art-orange-41)" strokeWidth="3" opacity=".52" fill="none"/>
      <ellipse cx="-5" cy="-10" rx="8" ry="3" fill="var(--arc-art-yellow-95)" opacity=".5"/>
      <ellipse cx="10" cy="3" rx="6" ry="2.4" fill="var(--arc-art-rose-17)" opacity=".7"/>
    </g>)}
  </g>
})
export function StarGem({hp,lit}:{hp:number;lit:boolean}) {
  if (!hp) return <circle r="2" fill="var(--arc-art-violet-61)"/>
  return <>
    {hp===2 && <circle r="15.5" fill="var(--arc-art-sky-44)" stroke="var(--arc-art-sky-49)" strokeWidth="2"/>}
    {lit && <circle r={hp===2?18:14.5} fill="var(--arc-art-teal-35)" stroke="var(--arc-art-teal-38)" strokeDasharray="4 3" strokeWidth="1.5"/>}
    <g data-gem="">
      <path d="M0 -11.6L3.8 -4L12 -2.4L6 3.3L7.4 11L0 7.6L-7.4 11L-6 3.3L-12 -2.4L-3.8 -4Z" fill="var(--arc-art-amber-20)" stroke="var(--arc-art-red-8)" strokeWidth="2" strokeLinejoin="round"/>
      <path d="M0 -12L3.6 -4.7L11.6 -3L5.7 2.7L7.2 10L0 6.4L-7.2 10L-5.7 2.7L-11.6 -3L-3.6 -4.7Z" fill="var(--arc-art-yellow-14)" stroke="var(--arc-art-yellow-96)" strokeWidth="1.3" strokeLinejoin="round"/>
      <path d="M0 0L0 -11L-3.6 -4L-11 -3L-5 2L-7 9Z" fill="var(--arc-art-yellow-62)"/>
      <path d="M0 0L11 -3L5.5 2.7L7 9L0 6Z" fill="var(--arc-art-amber-9)"/>
      <path d="M0 0L7 9L0 6L-7 9" fill="var(--arc-art-amber-25)"/>
      <path d="M-7 -3L-3 -4L-1 -8" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round"/>
    </g>
  </>
}
