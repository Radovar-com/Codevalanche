import "../art-palette.css"
import { memo } from "react"

const palettes = [
  ["var(--arc-art-blue-11)","var(--arc-art-sky-29)","var(--arc-art-jade-15)","var(--arc-art-sky-15)","var(--arc-art-sky-8)","var(--arc-art-yellow-32)"],
  ["var(--arc-art-indigo-13)","var(--arc-art-blue-41)","var(--arc-art-sky-46)","var(--arc-art-sky-19)","var(--arc-art-blue-17)","var(--arc-art-teal-47)"],
  ["var(--arc-art-magenta-4)","var(--arc-art-rose-21)","var(--arc-art-orange-33)","var(--arc-art-rose-9)","var(--arc-art-magenta-2)","var(--arc-art-yellow-44)"],
  ["var(--arc-art-blue-18)","var(--arc-art-violet-46)","var(--arc-art-amber-40)","var(--arc-art-indigo-31)","var(--arc-art-indigo-19)","var(--arc-art-yellow-70)"],
  ["var(--arc-art-violet-4)","var(--arc-art-indigo-36)","var(--arc-art-violet-57)","var(--arc-art-indigo-25)","var(--arc-art-indigo-12)","var(--arc-art-teal-48)"],
]
export const Forest = memo(function Forest({ zone, prefix }: { zone: number; prefix: string }) {
  const [ink,far,haze,pine,night,star] = palettes[zone] ?? palettes[0]
  const url = (key: string) => "url(#" + prefix + key + ")"
  return <svg aria-hidden="true" focusable="false" width="100%" height="100%" viewBox="0 0 540 800" preserveAspectRatio="xMidYMin slice">
    <defs>
      <linearGradient id={prefix+"sky"} x2="0" y2="1">
        <stop stopColor={ink}/><stop offset=".18" stopColor={far}/><stop offset=".27" stopColor={haze}/>
        <stop offset=".57" stopColor={pine}/><stop offset="1" stopColor={night}/>
      </linearGradient>
      <radialGradient id={prefix+"halo"}><stop stopColor={star}/><stop offset="1" stopColor={star} stopOpacity="0"/></radialGradient>
      <path id={prefix+"tree"} d="M0 -87Q-6 -60 -15 -51L-10 -52L-22 -35L-16 -36L-26 -21L-17 -23L-33 -5Q-16 -8 -2 -5L-2 5H3V-5L30 -4L13 -23L27 -19L14 -38L21 -36L9 -54L15 -53Z"/>
      <path id={prefix+"leaf"} d="M0 0Q-16 -24 3 -44Q22 -17 0 0" />
    </defs>
    <path d="M0 0H540V800H0Z" fill={url("sky")}/>
    <circle cx="432" cy="73" r="151" fill={url("halo")} opacity=".5"/>
    <circle cx="432" cy="73" r="42" fill={star}/>
    <path fill={haze} opacity=".7" d="M304 98Q323 97 370 81L486 85Q372 88 372 101M413 58L540 50V64Z"/>
    <path fill={pine} opacity=".64" d="M0 81L81 125L187 62L270 125L341 93L382 125L508 45L540 48V234H0Z"/>
    {[0,1,2].map(n=><g key={n} fill={n===2?night:pine} opacity={.55+n*.2}>
      {Array.from({length:26},(_,j)=>{
        const x=j*22, y=145+n*20+11*Math.sin(j/3+n)
        return <use key={j} href={"#"+prefix+"tree"} transform={"translate("+x+" "+y+") scale("+(.4+((n*17+j*31)%12)/24+Math.abs(x-270)/520)+")"}/>
      })}
    </g>)}
    {[0,1].map(n=><g key={n} transform={n ? "translate(540 0) scale(-1 1)" : ""}>
      <path d="M0 0H102Q22 30 18 98T25 377L0 506Z" fill={night}/>
      <path d="M0 733Q92 649 198 757L266 800H0Z" fill={pine}/>
      {Array.from({length:13},(_,i)=><use key={i} href={"#"+prefix+"leaf"} fill={i%3===0?haze:i%3===1?night:pine}
        opacity={i%3===0?.35:.88} transform={"translate("+(i*11)+" "+(i<8?5:751)+") rotate("+(i<8?107+i*19:i*27)+") scale("+(1+i%3*.42)+")"}/>)}
    </g>)}
    {Array.from({length:44},(_,i)=><g key={i} transform={"translate("+((i*97+16)%540)+" "+(i<30?(i*23+19)%128:687+((i*43)%109))+")"}>
      <circle r={5+i%13} fill={url("halo")} opacity=".53"/>
      <circle r={.9+i%3*.63} fill={star}/>
    </g>)}
  </svg>
})
