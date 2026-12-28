import "../../art-palette.css"
import { useId } from "react"

const palettes = [
  ["var(--arc-art-magenta-14)", "var(--arc-art-red-37)", "var(--arc-art-amber-38)", "var(--arc-art-red-10)", "var(--arc-art-rose-12)", "var(--arc-art-violet-17)", "var(--arc-art-indigo-8)", "var(--arc-art-orange-22)"],
  ["var(--arc-art-blue-23)", "var(--arc-art-teal-14)", "var(--arc-art-jade-30)", "var(--arc-art-sky-32)", "var(--arc-art-blue-32)", "var(--arc-art-indigo-22)", "var(--arc-art-blue-6)", "var(--arc-art-teal-23)"],
  ["var(--arc-art-indigo-16)", "var(--arc-art-violet-45)", "var(--arc-art-rose-39)", "var(--arc-art-violet-38)", "var(--arc-art-violet-24)", "var(--arc-art-violet-14)", "var(--arc-art-indigo-3)", "var(--arc-art-rose-30)"]
]

export function Scene({ enemy, hit = false, art = false }: { enemy: number; hit?: boolean; art?: boolean }) {
  const id = "hunt" + useId().replace(/[^a-z0-9]/gi, "")
  const [sky, dusk, gold, ridge, rock, shade, ink, fire] = palettes[enemy]
  const fill = (name: string) => "url(#" + id + name + ")"
  const sides = [1, -1]
  return <svg aria-hidden="true" viewBox={art ? "0 0 360 180" : "0 0 360 150"} xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id={id+"sky"} x2="0" y2="1">
        <stop stopColor={sky}/><stop offset=".44" stopColor={dusk}/><stop offset=".74" stopColor={gold}/>
      </linearGradient>
      <linearGradient id={id+"armor"} x2=".2" y2="1">
        <stop stopColor={ridge}/><stop offset=".6" stopColor={rock}/><stop offset="1" stopColor={shade}/>
      </linearGradient>
      <linearGradient id={id+"horn"} x2="0" y2="1">
        <stop stopColor="var(--arc-art-yellow-100)"/><stop offset=".44" stopColor={gold}/><stop offset="1" stopColor={fire}/>
      </linearGradient>
      <radialGradient id={id+"light"}>
        <stop stopColor="var(--arc-art-yellow-90)"/><stop offset=".5" stopColor={gold} stopOpacity=".5"/><stop offset="1" stopColor={dusk} stopOpacity="0"/>
      </radialGradient>
      <linearGradient id={id+"floor"} x2="0" y2="1">
        <stop stopColor={shade}/><stop offset="1" stopColor={ink}/>
      </linearGradient>
    </defs>
    <path d="M0 0H360V180H0Z" fill={fill("sky")}/>
    <circle cx="92" cy="58" r="95" fill={fill("light")}/>
    <circle cx="92" cy="58" r="34" fill="var(--arc-art-yellow-66)"/>
    <path d="M0 29H43L76 32H0M33 53H107L96 55H12M94 39H145L181 43H115M271 22H360V29H312L322 26M46 69H123L171 72H32" fill={gold} opacity=".68"/>
    <path d="M0 76L36 42L67 87L83 75L102 90L149 51L173 76L184 66L225 88L275 57L304 70L331 42L360 67V140H0Z" fill={ridge}/>
    <path d="M36 42L23 79L32 75L51 89L0 90V75M149 51L137 86L144 80L157 103L102 90M331 42L324 69L343 85L294 77" fill={rock} opacity=".7"/>
    <path d="M0 62L59 96L108 103L146 87L182 85L228 100L299 86L360 53V124H0Z" fill={rock}/>
    {[ [121,81,0.65],[137,76,0.8],[154,53,1.1],[167,68,0.82],[183,86,0.5],[21,66,1],[336,57,1.3] ].map(([x,y,z]) =>
      <g key={x} transform={`translate(${x} ${y}) scale(${z})`}>
        <path d="M-6 55V0H-9L0 -23L9 0H6V55Z" fill={shade}/>
        <path d="M0 -23L6 -3H2" fill={ridge}/>
        <path d="M-2 4H1V11H-2ZM2 19H4V24H2ZM-4 30H-2V35H-4Z" fill={gold}/>
      </g>)}
    <path d="M0 75L56 100L107 108L153 91L200 105L360 77V180H0Z" fill={shade}/>
    <path d="M0 102L100 112L166 107L214 112L360 99V153H0Z" fill={dusk}/>
    <path d="M0 114H189L163 117H104L204 125H95L8 138M230 110H360V129L141 133L229 122L312 120" fill={gold}/>
    {Array.from({ length: 36 }, (_, i) => <circle key={i} cx={(i*79+14)%360} cy={(i*i*11+19)%112} r={i%3*.45+.45} fill="var(--arc-art-yellow-92)" opacity={i%2?.6:1}/>)}
    <path d="M0 109L36 106H99L124 117L109 129L142 150H173L151 132L178 116L202 111L327 108L360 116V180H0Z" fill={fill("floor")}/>
    <path d="M0 109L36 106H99L124 117L108 121L94 116L65 120L0 116M178 116L202 111L327 108L360 116L305 122L223 124" fill={ridge} stroke={gold} strokeWidth="1.5"/>
    <path d="M0 119L44 124L68 120L101 126L90 152L181 157L161 135L190 121L261 130L360 119V180H0Z" fill={ink}/>
    <ellipse cx="260" cy="114" rx="61" ry="6" fill={ink} opacity=".72"/>
    <g transform={art ? "translate(252 88) scale(1.16)" : "translate(258 72)"} stroke={ink} strokeWidth="2.7" strokeLinejoin="round">
      {sides.map(n => <g key={n} transform={`scale(${n} 1)`}>
        {enemy === 0 ? <>
          <path d="M23 1Q53 -41 79 -32Q66 -8 75 13Q56 6 55 28L24 25" fill={fill("armor")}/>
          <path d="M33 7L70 -27L53 5L44 1L48 15Z" fill={fire} stroke="none"/>
          <path d="M24 -26Q47 -27 52 -57Q64 -29 38 -9Z" fill={fill("horn")}/>
          <path d="M51 -39L56 -36M47 -29L54 -25" stroke={ridge} strokeWidth="1.8"/>
        </> : enemy === 1 ? <>
          <path d="M29 -22L65 -49L61 -16L80 -27L67 8L78 3L49 32L27 25" fill={fill("horn")}/>
          <path d="M59 -37L45 8L73 -17L55 16L35 2Z" fill={ridge} stroke="none"/>
        </> : <>
          <path d="M24 -12Q72 -6 68 -47Q84 -31 62 -8L81 -14Q77 12 44 14L74 28L39 35L20 22Z" fill={fill("armor")}/>
          <path d="M34 1Q70 -7 71 -23Q69 -2 34 9" fill={fire} stroke="none"/>
        </>}
        <path d="M0 14L33 2L47 36L31 43H0" fill={shade}/>
        <path d="M29 24L45 17L57 29L54 40L30 42L25 37Z" fill={fill("armor")}/>
        <path d="M34 33L33 42L42 34L44 42L51 33" fill={gold} strokeWidth="1.5"/>
      </g>)}
      <path d="M-39 -13L-23 -36L0 -44L23 -36L39 -13L33 12L17 24L0 31L-17 24L-33 12Z" fill={fill("armor")}/>
      <path d="M-37 -13L-20 -32L0 -41L19 -33L0 -33L-14 -26Z" stroke="none" fill={gold}/>
      {enemy === 2 && <path d="M-23 -32L-30 -57L-11 -46L0 -64L11 -46L30 -57L23 -32L0 -38Z" fill="var(--arc-art-yellow-4)"/>}
      <path d="M-37 -10L0 -2L37 -10L29 10L0 22L-29 10Z" fill={ink}/>
      {sides.map(n => <g key={n} transform={`scale(${n} 1)`} stroke="none">
        <circle cx="19" cy="-1" r="22" fill={fill("light")} opacity=".5"/>
        {enemy === 1 ? <>
          <circle cx="18" cy="-2" r="15" fill={ink} stroke={fire}/>
          <circle cx="18" cy="-2" r="10" fill={gold}/>
          <circle cx="18" cy="-2" r="6" fill={ink}/>
          <circle cx="16" cy="-5" r="2" fill="var(--arc-art-gray-2)"/>
        </> : <>
          <path d="M5 0L32 -10Q27 14 9 6Z" fill="var(--arc-art-yellow-106)" stroke={fire} strokeWidth="2"/>
          <path d="M17 -3L23 -5L20 4Z" fill={dusk}/>
        </>}
        <path d="M6 -11L24 -24L44 -26L34 -14L13 -9Z" fill={ridge}/>
        <path d="M9 -12L24 -24L44 -26L27 -21Z" fill={gold}/>
      </g>)}
      <path d="M0 -34L7 -23L0 -11L-7 -23Z" fill={fire} stroke={gold} strokeWidth="1.6"/>
      <path d="M0 -30L3 -23L0 -17L-2 -23Z" fill="white" stroke="none"/>
      {enemy === 1 ? <path d="M-8 9L0 1L8 9L0 21Z" fill="var(--arc-art-amber-44)"/> : <>
        <path d="M-18 17L-12 9L0 6L12 9L18 17L0 23Z" fill={rock}/>
        <path d="M-9 13L-5 15M9 13L5 15" strokeLinecap="round"/>
        <path d="M-16 18L-12 26L-8 21M16 18L12 26L8 21" stroke="none" fill="var(--arc-art-yellow-89)"/>
      </>}
      {hit && <circle r="61" fill={fill("light")} stroke="none"/>}
    </g>
  </svg>
}

export function Face({ value }: { value: number }) {
  return <svg viewBox="0 0 48 48" aria-hidden="true" fill="currentColor">
    {value % 2 === 1 && <circle cx="24" cy="24" r="4.3"/>}
    {value >= 2 && <><circle cx="12" cy="12" r="4.3"/><circle cx="36" cy="36" r="4.3"/></>}
    {value >= 4 && <><circle cx="36" cy="12" r="4.3"/><circle cx="12" cy="36" r="4.3"/></>}
    {value === 6 && <><circle cx="12" cy="24" r="4.3"/><circle cx="36" cy="24" r="4.3"/></>}
  </svg>
}
