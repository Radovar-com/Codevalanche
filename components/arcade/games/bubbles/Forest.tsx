import "../../art-palette.css"
import { memo, type Ref } from "react"

const fruits = [
  ["var(--arc-art-red-47)", "var(--arc-art-red-22)", "var(--arc-art-rose-11)", "var(--arc-art-rose-1)", "M0 8Q-12 0 -7 -5Q-4 -9 0 -4Q4 -9 7 -5Q12 0 0 8"],
  ["var(--arc-art-teal-37)", "var(--arc-art-teal-17)", "var(--arc-art-blue-37)", "var(--arc-art-blue-26)", "M0 -9 7 0 0 9 -7 0Z"],
  ["var(--arc-art-yellow-71)", "var(--arc-art-amber-30)", "var(--arc-art-orange-15)", "var(--arc-art-red-5)", "M0 -9 3 -3 9 -2 5 2 6 8 0 5 -6 8 -5 2 -9 -2 -3 -3Z"],
  ["var(--arc-art-lime-11)", "var(--arc-art-green-9)", "var(--arc-art-jade-8)", "var(--arc-art-jade-2)", "M-6 7Q-12 -6 7 -8Q10 10 -4 7L4 -4Z"],
  ["var(--arc-art-magenta-30)", "var(--arc-art-violet-53)", "var(--arc-art-violet-40)", "var(--arc-art-violet-19)", "M4 -8A8.5 8.5 0 1 0 8 4Q-4 5 4 -8"],
]
export function Orb({ id, color, x, y, scale = 1, ref }: {
  id: string; color: number; x: number; y: number; scale?: number; ref?: Ref<SVGUseElement>
}) {
  return <use ref={ref} href={`#${id}orb${color}`} transform={`translate(${x} ${y}) scale(${scale})`}/>
}
export const Forest = memo(function Forest({ id, level }: { id: string; level: number }) {
  const ref = (k: string) => `url(#${id}${k})`
  return <g>
    <defs>
      <linearGradient id={id+"sky"} x2="0" y2="1">
        <stop stopColor="var(--arc-art-violet-10)"/><stop offset=".64" stopColor={["var(--arc-art-violet-37)","var(--arc-art-blue-36)","var(--arc-art-magenta-23)"][level%3]}/>
        <stop offset="1" stopColor="var(--arc-art-rose-35)"/>
      </linearGradient>
      <radialGradient id={id+"glow"}>
        <stop stopColor="var(--arc-art-amber-60)" stopOpacity=".6"/><stop offset="1" stopColor="var(--arc-art-amber-60)" stopOpacity="0"/>
      </radialGradient>
      <linearGradient id={id+"cap"} x2="0" y2="1">
        <stop stopColor="var(--arc-art-red-44)"/><stop offset=".5" stopColor="var(--arc-art-rose-27)"/><stop offset="1" stopColor="var(--arc-art-magenta-21)"/>
      </linearGradient>
      <g id={id+"mushroom"}>
        <circle cy="-3" r="52" fill={ref("glow")}/>
        <path d="M-10 37Q-8 16 -2 3H6Q4 19 13 37Z" fill="var(--arc-art-orange-38)"/>
        <ellipse rx="29" ry="9" fill="var(--arc-art-amber-27)" stroke="var(--arc-art-yellow-26)" strokeWidth="2"/>
        <path d="M-32 0Q-16 -32 0 -31T32 1Q0 -7 -32 0" fill={ref("cap")}/>
        <g fill="var(--arc-art-amber-54)"><ellipse cx="-11" cy="-19" rx="6" ry="4" transform="rotate(-25 -11 -19)"/>
          <circle cx="7" cy="-12" r="4"/><circle cx="13" cy="-20" r="2.5"/><circle cx="-19" cy="-10" r="2"/></g>
      </g>
      <g id={id+"frond"}>
        <path d="M0 0Q-9 -34 9 -44Q19 -21 0 0" fill="var(--arc-art-teal-10)"/>
        <path d="M0 0Q-9 -34 9 -44Z" fill="var(--arc-art-jade-14)"/>
      </g>
      <g id={id+"edge"}>
        <path d="M0 48Q37 91 7 166Q25 238 8 291L0 333" stroke="var(--arc-art-violet-11)" strokeWidth="31" fill="none"/>
        <path d="M17 34V285" stroke="var(--arc-art-violet-59)" strokeOpacity=".47" strokeWidth="2" strokeDasharray="5 6"/>
        {Array.from({ length: 10 }, (_,i) => <use key={i} href={"#"+id+"frond"}
          transform={`translate(0 ${i*25+50}) rotate(${20+i*7%25}) scale(.7)`}/>)}
        <path d="M0 322Q30 293 67 334T188 357V390H0Z" fill="var(--arc-art-violet-18)"/>
        <use href={"#"+id+"mushroom"} transform="translate(24 324) rotate(-17) scale(1.3)"/>
        <use href={"#"+id+"mushroom"} transform="translate(74 341) rotate(17) scale(.8)"/>
        <path d="M0 348Q45 332 99 359T182 378V390H0Z" fill="var(--arc-art-indigo-10)"/>
        {[0,1,2,3,4,5].map(i => <use key={i} href={"#"+id+"frond"}
          transform={`translate(${i * 19} 391) rotate(${i * 47 % 105 - 50}) scale(${1.4-i*.12})`}/>)}
      </g>
      {fruits.map(([top,mid,base,edge,mark],i) => <g key={i}>
        <radialGradient id={id+"skin"+i} cx=".38" cy=".23" r=".8">
          <stop stopColor={top}/><stop offset=".52" stopColor={mid}/><stop offset=".9" stopColor={base}/><stop offset="1" stopColor={mid}/>
        </radialGradient>
        <g id={id+"orb"+i}>
          <circle cy="1" r="17.6" fill={edge} stroke="var(--arc-art-violet-6)" strokeWidth="1.1"/>
          <circle cy="-.7" r="16.5" fill={ref("skin"+i)} stroke={top} strokeWidth="1.1"/>
          <path d={mark} fill="var(--arc-art-yellow-109)" stroke={edge} strokeWidth=".7" strokeLinejoin="round" opacity=".91"/>
          <ellipse cx="-7" cy="-10.5" rx="5" ry="2.4" transform="rotate(-32 -7 -10.5)" fill="var(--arc-art-gray-2)" opacity=".85"/>
          <circle cx="-12" cy="-5" r="1.5" fill="white"/>
          <path d="M5 12Q11 9 12 4" stroke={top} strokeWidth="2" opacity=".6" strokeLinecap="round" fill="none"/>
        </g>
      </g>)}
    </defs>
    <path d="M0 0H360V390H0Z" fill={ref("sky")}/>
    <circle cx="180" cy="205" r="130" fill={ref("glow")} opacity=".38"/>
    <path d="M0 232Q106 259 177 332Q292 241 360 254V390H0Z" fill="var(--arc-art-violet-22)" opacity=".56"/>
    {[55,91,119,255,276,310].map((x,i) => <path key={x} fill="var(--arc-art-violet-7)" opacity=".36"
      transform={`translate(${x} 0) scale(${i<3?1:-1} 1)`} d="M-7 0H7Q-15 126 36 87Q5 121 8 155T21 316H-17Q-2 201 -10 176T-47 117Q15 176 -7 0"/>)}
    {Array.from({length: 55}, (_,i) => <g key={i} transform={`translate(${i*89%350} ${i*47%310+60})`}>
      <circle r={5+i%4} fill={ref("glow")} opacity=".57"/>
      <circle r={.7+i%3*.45} fill="var(--arc-art-yellow-72)"/>
    </g>)}
    <use href={"#"+id+"edge"}/><use href={"#"+id+"edge"} transform="translate(360 0) scale(-1 1)"/>
    <path d="M0 33Q59 41 93 35T177 35T254 35T360 32V0H0Z" fill="var(--arc-art-indigo-11)"/>
    <path d="M18 37H342" stroke="var(--arc-art-violet-56)" strokeWidth="2"/>
    <path d="M20 305H340" stroke="var(--arc-art-orange-37)" strokeWidth="2" strokeDasharray="3 7" opacity=".88"/>
    <g transform="translate(180 352)">
      {Array.from({ length: 10 }, (_,i) => <path key={i} transform={`rotate(${i*36})`}
        d="M0 0Q-19 -15 0 -34Q19 -15 0 0" fill="var(--arc-art-violet-48)" stroke="var(--arc-art-violet-65)" strokeWidth="1.5"/>)}
      <circle r="24" fill="var(--arc-art-violet-20)" stroke="var(--arc-art-yellow-35)" strokeWidth="3"/>
    </g>
  </g>
})
