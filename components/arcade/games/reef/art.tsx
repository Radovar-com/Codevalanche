import "../../art-palette.css"
import { useId } from "react"
import css from "./reef.module.css"

const colors = [
  ["var(--arc-art-orange-40)","var(--arc-art-red-36)","var(--arc-art-red-4)"], ["var(--arc-art-jade-32)","var(--arc-art-jade-13)","var(--arc-art-teal-7)"],
  ["var(--arc-art-teal-42)","var(--arc-art-sky-41)","var(--arc-art-blue-34)"], ["var(--arc-art-magenta-32)","var(--arc-art-violet-55)","var(--arc-art-violet-34)"],
  ["var(--arc-art-yellow-76)","var(--arc-art-amber-29)","var(--arc-art-orange-12)"],
]
export function Tile({id,x,y,size=31}:{id:number;x:number;y:number;size?:number}) {
  const [light,mid,shadow] = colors[id]
  return <g transform={`translate(${x} ${y}) scale(${size/31})`}>
    <rect x={1} y={1} width={29} height={29} rx={6} fill={shadow} />
    <rect x={1.6} y={1.5} width={27.8} height={25.6} rx={5.5} fill={mid} stroke={light} strokeWidth={1.2}/>
    <path d="M3 19V7Q3 2 9 2H24L19 8H10Z" fill={light} opacity=".6"/>
    <path d="M6 25L12 21H21L28 10V21Q28 26 22 26Z" fill={shadow} opacity=".32"/>
    <path d="M6 8Q6 5 10 5H17" fill="none" stroke="var(--arc-art-gray-2)" opacity=".8" strokeLinecap="round" strokeWidth="1.7"/>
    <path d="M20 17L24 13M19 21L23 17" stroke={light} opacity=".55" strokeLinecap="round" strokeWidth="1.6"/>
  </g>
}
export function Chest({x=0,y=0}:{x?:number;y?:number}) {
  return <g transform={`translate(${x} ${y})`}>
    <path d="M2 14V10Q2 4 8 4H23Q29 4 29 10V14L28 26H3Z" fill="var(--arc-art-orange-3)" stroke="var(--arc-art-yellow-10)" strokeWidth="2"/>
    <path d="M3 11Q4 5 8 5H23Q28 5 28 11ZM4 18H27V23H4Z" fill="var(--arc-art-orange-20)"/>
    <path d="M8 5V26M23 5V26M2 14H29" stroke="var(--arc-art-yellow-3)" strokeWidth="2.6"/>
    <path d="M3 9Q4 4 9 4H22M2 13H29M4 25H27" stroke="var(--arc-art-yellow-53)" strokeWidth="1.4" fill="none"/>
    <rect x="11.5" y={11} width={8} height={9} rx={2} fill="var(--arc-art-yellow-47)" stroke="var(--arc-art-orange-6)"/>
    <path d="M15.5 14V17" stroke="var(--arc-art-red-1)" strokeWidth="2.5" strokeLinecap="round"/>
    <path d="M24 5L26 0L27 5L31 6L27 7L26 12L25 7L20 6Z" fill="white"/>
  </g>
}
function Fish({place}:{place:string}) {
  return <g transform={place}>
    <path d="M7 1Q0 -7 -3 -5L-2 7Q2 8 7 3Q16 14 29 2Q21 -9 7 1" fill="var(--arc-art-orange-23)" stroke="var(--arc-art-red-6)"/>
    <path d="M12 -1Q10 1 12 6M22 -2Q19 1 22 6" fill="none" stroke="var(--arc-art-yellow-75)" strokeWidth={3}/>
    <circle cx="25" cy="1" r="1.4" fill="var(--arc-art-blue-13)"/>
    <path d="M12 -3Q17 -9 21 -3M18 2L13 5L15 1" fill="var(--arc-art-amber-26)"/>
  </g>
}
export function Sea() {
  const id = useId()
  return <svg viewBox="0 0 320 226" width="100%" aria-hidden="true" className={css.sea}>
    <defs>
      <linearGradient id={id} x2="0" y2="1">
        <stop stopColor="var(--arc-art-teal-16)"/><stop offset=".35" stopColor="var(--arc-art-sky-30)"/>
        <stop offset=".78" stopColor="var(--arc-art-blue-21)"/><stop offset="1" stopColor="var(--arc-art-blue-12)"/>
      </linearGradient>
    </defs>
    <path fill={`url(#${id})`} d="M0 0H320V226H0Z"/>
    <path d="M10 0H29L0 101V35ZM38 0H72L4 140ZM286 0H297L250 149ZM300 0H320L273 126Z" fill="var(--arc-art-jade-29)" opacity=".19"/>
    <path d="M0 7Q20 14 48 5T100 4M258 9Q277 3 291 8T326 8" stroke="var(--arc-art-teal-41)" strokeWidth="2" fill="none" opacity=".46"/>
    {Array.from({length:34},(_,i)=><circle key={i} cx={(i%2?277:4)+(i*17)%40} cy={12+i*37%185} r={i%4+.4} stroke="var(--arc-art-teal-43)" opacity={i%3===0?.68:.27} fill="var(--arc-art-jade-35)"/>)}
    <Fish place="translate(288 63) scale(-.55 .55)"/>
    <Fish place="translate(311 77) scale(-.93 .93)"/>
    <Fish place="translate(6 115) scale(1.05)"/>
    {[0,1].map(side=><g key={side} transform={side?"translate(320 0) scale(-1 1)":""}>
      <path d="M0 145Q23 172 18 201L55 187V226H0" fill="var(--arc-art-blue-15)"/>
      <path d="M2 223Q19 205 6 166Q27 189 17 208Q22 190 44 175Q26 194 29 219" fill="var(--arc-art-teal-12)"/>
      <path d="M9 220Q15 202 -3 192M17 221Q31 192 44 195M8 203L6 184" stroke="var(--arc-art-jade-19)" strokeWidth="4" fill="none" strokeLinecap="round"/>
      <g transform={side?"translate(-2 -15)":""} stroke={side?"var(--arc-art-red-41)":"var(--arc-art-red-31)"} fill="none" strokeLinecap="round">
        <path d="M36 232Q23 194 33 155M32 195Q17 182 18 166M30 179Q43 171 43 159" strokeWidth="5"/>
        <path d="M32 165L25 153M18 177L9 172V164M38 173L45 170M24 186L23 177" strokeWidth="3.5"/>
      </g>
      <path d="M0 220Q10 204 29 217Q39 198 61 213V226H0" fill="var(--arc-art-blue-10)"/>
      <path d="M0 222Q10 207 24 217M34 215Q40 208 48 210" stroke="var(--arc-art-blue-42)" strokeWidth="4" fill="none"/>
    </g>)}
  </svg>
}
