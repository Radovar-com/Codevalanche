import "../../art-palette.css"
import { useId } from "react"

export function Core({ progress }: { progress: number }) {
  const id = "reactor" + useId().replace(/[^a-z0-9]/gi, "")
  return <svg viewBox="0 0 100 100" aria-hidden="true">
    <defs>
      <radialGradient id={id+"sun"}>
        <stop stopColor="var(--arc-art-yellow-13)"/><stop offset=".52" stopColor="var(--arc-art-amber-13)"/>
        <stop offset=".85" stopColor="var(--arc-art-orange-21)"/><stop offset="1" stopColor="var(--arc-art-yellow-60)"/>
      </radialGradient>
      <radialGradient id={id+"glow"}>
        <stop stopColor="var(--arc-art-amber-15)"/><stop offset=".7" stopColor="var(--arc-art-amber-16)" stopOpacity=".4"/>
        <stop offset="1" stopColor="var(--arc-art-amber-3)" stopOpacity="0"/>
      </radialGradient>
    </defs>
    <circle cx="50" cy="50" r="50" fill={"url(#"+id+"glow)"}/>
    <g fill="none" strokeLinecap="round">
      <circle cx="50" cy="50" r="44" stroke="var(--arc-art-sky-16)" strokeWidth="7"/>
      <circle cx="50" cy="50" r="44" stroke="var(--arc-art-sky-37)" strokeDasharray="1 6" strokeWidth="4"/>
      <circle cx="50" cy="50" r="44" pathLength="100" transform="rotate(-90 50 50)" stroke="var(--arc-art-jade-27)" strokeDasharray={100 * progress + " 100"} strokeWidth="4"/>
      {[28,148,268].map(deg => <g key={deg} transform={`rotate(${deg} 50 50)`}>
        <path d="M25 25A35 35 0 0 1 77 28" stroke="var(--arc-art-yellow-25)" strokeWidth="2"/>
        <path d="M37 9H63L58 17H42Z" fill="var(--arc-art-sky-26)" stroke="var(--arc-art-teal-18)"/>
        <path d="M45 12H55" stroke="var(--arc-art-jade-31)" strokeWidth="2"/>
      </g>)}
    </g>
    <circle cx="50" cy="50" r="30" fill={"url(#"+id+"sun)"} stroke="var(--arc-art-yellow-85)" strokeWidth="1.8"/>
    <path d="M31 36Q47 15 69 36Q52 29 31 36" fill="var(--arc-art-yellow-55)"/>
    <path d="M31 65Q51 72 69 65Q49 85 31 65" fill="var(--arc-art-orange-16)"/>
  </svg>
}

export function Circuit() {
  return <svg preserveAspectRatio="none" viewBox="0 0 340 260" aria-hidden="true">
    <g stroke="var(--arc-art-jade-20)" fill="none" opacity=".34">
      <path d="M0 13H31L48 30V56M0 26H27L38 37V55M0 86H37L51 100V140M0 165H20L31 154H62L84 133H120M50 86L80 116H103M0 242L34 208H77L105 236H266L288 258M0 252L36 216H74L103 245H260L275 260M293 0L333 40V203L296 242H275"/>
      <path d="M0 155H17L27 145H55L79 121H119M47 196H72L103 226H270L289 245H314L340 219M64 0V21L91 48H212M74 0V19L93 38H221" strokeWidth="2"/>
    </g>
    {[ [38,55],[51,140],[20,165],[34,208],[72,196],[64,21],[296,242],[333,203],[27,145] ].map(([x,y]) =>
      <circle key={x} cx={x} cy={y} r="2" fill="var(--arc-art-jade-28)" opacity=".75"/>)}
  </svg>
}
