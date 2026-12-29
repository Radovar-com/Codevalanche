import "../../art-palette.css"
import { useId } from "react"

export function Grove({ season }: { season: number }) {
  const id = useId()
  const sky = ["var(--arc-art-teal-8)","var(--arc-art-blue-43)","var(--arc-art-violet-47)"][season]
  return <svg viewBox="0 0 360 450" preserveAspectRatio="none" width="100%" height="100%" aria-hidden="true">
    <defs>
      <radialGradient id={id} cy=".4" r=".65">
        <stop stopColor={sky}/><stop offset="1" stopColor="var(--arc-art-sky-2)"/>
      </radialGradient>
      <radialGradient id={id+"g"}>
        <stop stopColor="var(--arc-art-yellow-94)"/><stop offset=".18" stopColor="var(--arc-art-lime-6)" stopOpacity=".6"/>
        <stop offset="1" stopColor="var(--arc-art-lime-4)" stopOpacity="0"/>
      </radialGradient>
      <path id={id+"l"} d="M0 0Q-2-29 33-33Q30-5 0 0Z"/>
    </defs>
    <path d="M0 0H360V450H0Z" fill={`url(#${id})`}/>
    {[false,true].map(flip=><g key={String(flip)} transform={flip?"translate(360) scale(-1 1)":""}>
      <path fill="var(--arc-art-sky-1)" opacity=".43" d="M0 0H92Q56 89 73 179Q91 88 122 42Q74 170 88 227L100 300H0Z"/>
      <path fill="var(--arc-art-sky-3)" d="M0 295Q40 144 17 64L0 21H32Q40 67 41 82Q58 67 63 22Q65 78 39 113Q65 215 54 305Z"/>
      <path fill="var(--arc-art-teal-1)" d="M0 0H175Q137 39 97 24Q68 67 33 51Q32 95 0 100Z"/>
      <path fill="var(--arc-art-teal-2)" d="M0 269Q82 215 121 316L184 349V450H0Z"/>
      <path fill="var(--arc-art-sky-4)" d="M0 265Q33 323 128 342L193 364V450H0Z"/>
      {[[1,134,32],[5,150,80],[0,273,-3],[16,325,-17],[0,311,79],[38,368,-10],[67,340,56],[81,358,16],[31,8,90],[52,14,66],[88,0,90]].map(([x,y,a],i)=>
        <use key={i} href={"#"+id+"l"} transform={`translate(${x} ${y}) rotate(${a}) scale(${i % 2 ? .8 : 1})`} fill={["var(--arc-art-teal-6)","var(--arc-art-teal-4)","var(--arc-art-jade-3)"][i%3]}/>)}
    </g>)}
    {Array.from({ length: 44 },(_,i)=><g key={i} transform={`translate(${(i*67+9)%360} ${(i*i*29+32)%365})`}>
      <circle r={5+i%4*3} fill={`url(#${id}g)`}/><circle r={1+i%3*.55} fill="var(--arc-art-lime-13)"/>
    </g>)}
  </svg>
}

function Face() {
  return <g fill="var(--arc-art-indigo-20)">
    <circle cx="27" cy="27" r="2"/><circle cx="37" cy="27" r="2"/>
    <path d="M30 30q2 3 4 0" fill="none" stroke="var(--arc-art-indigo-20)" strokeWidth="1.5" strokeLinecap="round"/>
  </g>
}

function Firefly() {
  return <g strokeLinecap="round">
    <path d="M30 22Q24 9 19 14M34 22Q40 9 45 14" stroke="var(--arc-art-violet-27)" fill="none" strokeWidth="3"/>
    <circle cx="32" cy="43" r="18" fill="var(--arc-art-yellow-16)" opacity=".4"/>
    <path d="M32 36C-2 60 0 8 25 25M32 36C66 60 64 8 39 25" stroke="var(--arc-art-sky-34)" strokeWidth="2" fill="var(--arc-art-teal-32)"/>
    <ellipse cx="32" cy="41" rx="12" ry="15" fill="var(--arc-art-amber-19)" stroke="var(--arc-art-orange-4)" strokeWidth="2"/>
    <ellipse cx="32" cy="44" rx="9" ry="10" fill="var(--arc-art-yellow-38)"/>
    <circle cx="29" cy="42" r="3" fill="white"/>
    <circle cx="32" cy="26" r="11" fill="var(--arc-art-rose-14)"/>
    <path d="M27 25v2m10-2v2" stroke="var(--arc-art-yellow-91)" strokeWidth="3.5"/>
    <path d="m51 5 2 6 6 2-6 2-2 6-2-6-6-2 6-2Z" fill="var(--arc-art-amber-14)"/>
  </g>
}

export function Back() {
  return <svg viewBox="0 0 64 64" aria-hidden="true">
    <path d="M10 19Q9 9 19 10M45 10Q55 9 54 19M10 45Q9 55 19 54M45 54Q55 55 54 45" stroke="var(--arc-art-green-13)" opacity=".52" strokeWidth="1.6" strokeLinecap="round" fill="none"/>
    <path d="M32 32Q12 11 15 32Q17 41 32 32Q47 41 49 32Q52 11 32 32Z" fill="var(--arc-art-jade-16)"/>
    <path d="M32 31Q19 37 22 42Q25 47 32 35Q39 47 42 42Q45 37 32 31Z" fill="var(--arc-art-jade-12)"/>
    <path d="M29 24Q24 16 22 20M35 24Q40 16 42 20" fill="none" stroke="var(--arc-art-jade-23)" strokeWidth="2"/>
    <circle cx="32" cy="27" r="5" fill="var(--arc-art-jade-1)" stroke="var(--arc-art-green-8)" strokeWidth="1.5"/>
    <ellipse cx="32" cy="39" rx="6" ry="9" fill="var(--arc-art-lime-9)" opacity=".35"/>
    <ellipse cx="32" cy="39" rx="4" ry="6" fill="var(--arc-art-lime-12)"/>
    <ellipse cx="31" cy="37" rx="1.5" ry="2" fill="var(--arc-art-gray-2)"/>
  </svg>
}

const motifs = [
  <Firefly/>,
  <g transform="rotate(-27 32 32)">
    <circle cx="32" cy="19" r="12" fill="var(--arc-art-violet-16)"/>
    <path d="M29 16v2m6-2v2" stroke="var(--arc-art-gray-2)" strokeWidth="3" strokeLinecap="round"/>
    <circle cx="32" cy="37" r="21" fill="var(--arc-art-red-16)" stroke="var(--arc-art-rose-7)" strokeWidth="2"/>
    <path d="M32 16v42" stroke="var(--arc-art-rose-4)" strokeWidth="3"/>
    {[[21,30],[43,30],[23,45],[41,45]].map(([x,y])=><circle key={x} cx={x} cy={y} r="4.6" fill="var(--arc-art-magenta-9)"/>)}
  </g>,
  <g>
    <path fill="var(--arc-art-blue-48)" stroke="var(--arc-art-indigo-32)" strokeWidth="2" d="M32 31C8-11-6 24 16 35C0 52 24 64 32 39C40 64 64 52 48 35C70 24 56-11 32 31Z"/>
    <path fill="var(--arc-art-sky-51)" d="M27 32Q12 32 13 17Q21 20 27 32M37 32Q52 32 51 17Q43 20 37 32"/>
    <circle cx="19" cy="44" r="5" fill="var(--arc-art-violet-67)"/><circle cx="45" cy="44" r="5" fill="var(--arc-art-violet-67)"/>
    <path d="M32 31Q32 19 25 15M32 31Q32 19 39 15" stroke="var(--arc-art-violet-32)" strokeWidth="2" fill="none"/>
    <ellipse cx="32" cy="34" rx="4" ry="13" fill="var(--arc-art-violet-32)"/>
  </g>,
  <g>{Array.from({length:6},(_,i)=><ellipse key={i} cx="32" cy="16" rx="10" ry="12" fill="var(--arc-art-rose-31)" stroke="var(--arc-art-rose-20)" strokeWidth="1.6" transform={`rotate(${i*60} 32 32)`}/>)}
    <circle cx="32" cy="32" r="13" fill="var(--arc-art-yellow-11)"/><g transform="translate(0 4)"><Face/></g>
  </g>,
  <g transform="rotate(22 32 32)">
    <path fill="var(--arc-art-orange-13)" stroke="var(--arc-art-orange-1)" strokeWidth="2.5" d="M14 24H50Q52 49 32 58Q12 49 14 24Z"/>
    <path d="M32 21Q26 4 43 7" fill="none" stroke="var(--arc-art-orange-2)" strokeWidth="5"/>
    <path fill="var(--arc-art-orange-5)" d="M9 29Q9 12 32 12T55 29Q30 34 9 29Z"/>
    <path d="M33 14Q37 1 57 7Q48 20 33 14Z" fill="var(--arc-art-green-2)"/>
    <path d="M20 35Q20 42 25 46" fill="none" stroke="var(--arc-art-amber-33)" strokeWidth="4" strokeLinecap="round"/>
  </g>,
  <g transform="rotate(-17 32 32)">
    <path d="M14 26H50L46 49Q32 63 18 49Z" fill="var(--arc-art-amber-61)" stroke="var(--arc-art-orange-9)" strokeWidth="2"/>
    <g transform="translate(0 16)"><Face/></g>
    <path d="M6 35C6 0 58 0 58 35Q32 42 6 35" fill="var(--arc-art-orange-18)" stroke="var(--arc-art-orange-7)" strokeWidth="2"/>
    <g fill="var(--arc-art-yellow-91)"><circle cx="19" cy="27" r="5"/><circle cx="33" cy="17" r="6"/><circle cx="45" cy="29" r="4"/></g>
  </g>,
  <g>
    <path d="M9 49Q33 45 42 31Q56 19 57 39Q55 58 9 54Z" fill="var(--arc-art-green-3)" stroke="var(--arc-art-jade-6)" strokeWidth="2"/>
    <path d="M47 35 45 19M53 33 58 22" stroke="var(--arc-art-sky-21)" strokeWidth="3" strokeLinecap="round"/>
    <circle cx="24" cy="32" r="19" fill="var(--arc-art-violet-54)" stroke="var(--arc-art-violet-36)" strokeWidth="2"/>
    <path d="M23 33Q26 21 32 31C39 51 3 44 14 25Q20 16 31 20" fill="none" stroke="var(--arc-art-magenta-34)" strokeWidth="4" strokeLinecap="round"/>
  </g>,
  <g>
    <path d="M10 30C2 4 32 6 31 21H33C32 6 62 4 54 30C76 65-12 65 10 30Z" fill="var(--arc-art-green-5)" stroke="var(--arc-art-green-1)" strokeWidth="2"/>
    <path d="M14 44Q32 34 50 44Q32 60 14 44" fill="var(--arc-art-lime-3)"/>
    {[20,44].map(x=><g key={x}><circle cx={x} cy="23" r="8" fill="var(--arc-art-gray-2)"/><circle cx={x} cy="23" r="5" fill="var(--arc-art-teal-3)"/></g>)}
    <path d="M26 34Q32 39 38 34" stroke="var(--arc-art-teal-3)" strokeWidth="2" fill="none"/>
  </g>,
  <g transform="rotate(18 32 32)">
    <path d="M31 27C8 28 8 2 24 9Q32 11 31 27C32 3 59 3 50 18Q44 26 31 27Z" fill="var(--arc-art-teal-31)" stroke="var(--arc-art-sky-36)" strokeWidth="2"/>
    <ellipse cx="32" cy="38" rx="24" ry="15" fill="var(--arc-art-amber-28)" stroke="var(--arc-art-rose-15)" strokeWidth="2"/>
    <path d="M20 25Q14 39 20 51M32 24Q25 39 32 52" stroke="var(--arc-art-rose-10)" strokeWidth="6" fill="none"/>
    <circle cx="44" cy="36" r="3" fill="var(--arc-art-magenta-7)"/><circle cx="48" cy="42" r="3" fill="var(--arc-art-orange-24)"/>
  </g>,
  <g>
    <path d="M34 5C35 24 6 27 13 46C23 68 61 54 51 32Z" fill="var(--arc-art-teal-15)" stroke="var(--arc-art-blue-44)" strokeWidth="2"/>
    <path d="M25 29Q14 44 25 46" stroke="var(--arc-art-teal-40)" strokeWidth="5" fill="none" strokeLinecap="round"/>
    <path d="m48 4 3 8 8 3-8 3-3 8-3-8-8-3 8-3Z" fill="var(--arc-art-blue-49)"/>
  </g>
]
export function Picture({ index }: { index: number }) {
  return <svg viewBox="0 0 64 64" aria-hidden="true">{motifs[index]}</svg>
}
