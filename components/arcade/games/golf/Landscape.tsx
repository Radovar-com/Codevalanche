import "../../art-palette.css"
import { memo, useId } from "react"
import { surface, type Course } from "./course.ts"

export function Star({ x, y, size = 1 }: { x: number; y: number; size?: number }) {
  return <g transform={`translate(${x} ${y}) scale(${size})`}>
    <circle r="15" fill="var(--arc-art-yellow-34)" opacity=".24" />
    <path d="M0 -12 3.8 -4 12 -3 6 3 7 11 0 7 -7 11 -6 3 -12 -3 -3.8 -4Z" fill="var(--arc-art-amber-31)" stroke="var(--arc-art-yellow-86)" strokeWidth="2" strokeLinejoin="round"/>
    <path d="M0 -8 0 1 -7 -2 -2 -2Z" fill="var(--arc-art-yellow-50)"/>
  </g>
}

export const Landscape = memo(function Landscape({ course: c, level }: { course: Course; level: number }) {
  const id = useId()
  const ref = (key: string) => `url(#${id}${key})`
  const [sky, mist, peak, shade, forest] = [
    ["var(--arc-art-sky-35)", "var(--arc-art-teal-33)", "var(--arc-art-sky-38)", "var(--arc-art-sky-25)", "var(--arc-art-sky-20)"],
    ["var(--arc-art-indigo-39)", "var(--arc-art-amber-43)", "var(--arc-art-violet-50)", "var(--arc-art-indigo-35)", "var(--arc-art-indigo-30)"],
    ["var(--arc-art-sky-24)", "var(--arc-art-teal-26)", "var(--arc-art-sky-40)", "var(--arc-art-sky-28)", "var(--arc-art-sky-17)"],
  ][level % 3]
  const line = c.green.map(([x, y]) => x + "," + y).join(" ")
  const cup = surface(c, c.cup).y
  const sunX = [81, 264, 158][level % 3]
  return <g>
    <defs>
      <linearGradient id={id+"sky"} x2="0" y2="1">
        <stop stopColor={sky}/><stop offset=".58" stopColor={mist}/><stop offset="1" stopColor="var(--arc-art-yellow-84)"/>
      </linearGradient>
      <linearGradient id={id+"rock"} x2="0" y2="1">
        <stop stopColor="var(--arc-art-orange-11)"/><stop offset="1" stopColor="var(--arc-art-magenta-11)"/>
      </linearGradient>
      <radialGradient id={id+"sun"}>
        <stop stopColor="var(--arc-art-yellow-82)"/><stop offset="1" stopColor="var(--arc-art-yellow-77)" stopOpacity="0"/>
      </radialGradient>
      <g id={id+"pine"}>
        <path d="M0 0 -7 19 -4 18 -12 31 -6 29 -15 45 15 45 6 29 12 31 4 18 7 19Z"/>
        <path d="M0 0 7 19 4 18 12 31 6 29 15 45 0 40Z" fill="var(--arc-art-blue-14)" opacity=".38"/>
      </g>
      <g id={id+"cloud"} fill="var(--arc-art-gray-2)">
        <path d="M0 0Q1 -6 12 -5Q15 -15 25 -11Q36 -34 54 -16Q64 -17 68 -8Q80 -10 84 -3L100 0Z"/>
        <rect y="4" x="19" width="46" height="2" rx="1"/>
      </g>
    </defs>
    <path fill={ref("sky")} d="M0 0H360V306H0Z"/>
    <circle cx={sunX} cy="91" r="87" fill={ref("sun")}/>
    <circle cx={sunX} cy="91" r="27" fill="var(--arc-art-yellow-96)"/>
    <g opacity=".8">
      <use href={"#"+id+"cloud"} transform="translate(-13 109) scale(1.09)"/>
      <use href={"#"+id+"cloud"} transform="translate(273 91) scale(.84)"/>
      <use href={"#"+id+"cloud"} transform="translate(131 70) scale(.51)"/>
    </g>
    <path d="M0 162 44 117 62 127 95 96 114 116 122 112 176 163 251 93 316 147 360 128V261H0Z" fill={peak} opacity=".53"/>
    <path d="M0 184 29 149 42 152 85 121 131 166 157 137 173 128 208 83 230 114 241 118 278 165 321 129 360 159V265H0Z" fill={peak}/>
    <path d="M208 83 230 114 241 118 278 165 254 182 211 135 214 121 203 116Z M85 121 131 166 117 184 91 153 94 151Z" fill={shade}/>
    <path d="M157 137 173 128 208 83 230 114 241 118 253 134 228 121 223 124 211 111 207 128 199 117 177 141 182 129Z M58 141 85 121 108 145 87 134 84 145 77 136Z" fill="var(--arc-art-sky-54)"/>
    <path d="M208 83 230 114 241 118 253 134 228 121 223 124 211 111 207 128 205 114Z" fill="var(--arc-art-sky-50)"/>
    <path d="M0 155 60 167 129 199 236 161 267 171 360 121V270H0Z" fill={shade} opacity=".82"/>
    <path d="M0 167Q101 210 185 190T360 167V269H0Z" fill={forest}/>
    {Array.from({ length: 34 }, (_, i) =>
      <use key={i} href={"#"+id+"pine"} fill={forest}
        transform={`translate(${i * 11} ${155 + Math.sin(i / 9) * 23 - (i * 13 % 15)}) scale(${.55 + i * 7 % 14 / 28})`}/>)}
    <g transform={`translate(${level % 3 === 1 ? 64 : 282} 58) scale(.72)`}>
      <path d="M-5 25 -4 33H4L5 25Z" fill="var(--arc-art-red-11)"/>
      <path d="M-5 28C-6 20 -16 16 -16 6A16 16 0 1 1 16 6C16 16 6 20 5 28Z" fill="var(--arc-art-red-23)"/>
      <path d="M-2 26C-3 19 -9 14 -9 5Q-9 -9 0 -10Q9 -9 9 5C9 14 3 19 2 26Z" fill="var(--arc-art-yellow-6)"/>
      <path d="M-4 34H4L3 41H-3Z" fill="var(--arc-art-red-3)"/>
    </g>
    {[[-1, 142, 1.99], [21, 166, 1.68], [59, 182, 1.33], [325, 154, 1.6], [350, 127, 2.2]].map(([x,y,s]) =>
      <use key={x} href={"#"+id+"pine"} fill="var(--arc-art-teal-5)" transform={`translate(${x} ${y}) scale(${s})`}/>)}
    {c.rock && <g transform={`translate(${c.rock[0]} ${c.rock[1]})`}>
      <path d="M-11 152V6L-7 0H8L11 4V152Z" fill="var(--arc-art-blue-39)" stroke="var(--arc-art-blue-28)" strokeWidth="2"/>
      <path d="M-10 5 -6 0H7L1 11 0 29 -10 45ZM-10 49 1 36 4 49 -10 63Z" fill="var(--arc-art-blue-50)"/>
      <path d="M-10 3H9" stroke="var(--arc-art-sky-52)" strokeWidth="4"/>
    </g>}
    <path d={`M${line}V306H0Z`} fill={ref("rock")}/>
    {Array.from({ length: 52 }, (_, i) => {
      const x = i * 71 % 360
      return <path key={i} d="M-4 0 -1 -3 4 -1 3 2 -2 2Z" fill={i%3 ? "var(--arc-art-magenta-5)" : "var(--arc-art-amber-48)"}
        transform={`translate(${x} ${surface(c,x).y + 22 + i * 31 % 50})`}/>
    })}
    {[["var(--arc-art-rose-6)",15,10],["var(--arc-art-jade-4)",11,9],["var(--arc-art-green-4)",6,9],["var(--arc-art-lime-5)",1.5,3]].map(([stroke,y,w]) =>
      <polyline key={y} points={line} fill="none" stroke={String(stroke)} transform={`translate(0 ${y})`} strokeLinejoin="round" strokeWidth={w}/>)}
    {c.sand && <g transform={`translate(${c.sand[0]} ${surface(c,c.sand[0]).y})`}>
      <rect width={c.sand[1]-c.sand[0]} height="11" rx="5" fill="var(--arc-art-yellow-24)"/>
      <path d={`M4 6h${c.sand[1]-c.sand[0]-8}`} stroke="var(--arc-art-amber-4)" strokeWidth="3" strokeDasharray="3 4"/>
    </g>}
    {c.springs?.map(([x,y]) => <g key={x} transform={`translate(${x} ${y})`}>
      <circle r="15" fill="var(--arc-art-magenta-13)" stroke="var(--arc-art-yellow-39)" strokeWidth="2"/>
      <circle r="11" fill="var(--arc-art-red-30)"/><path d="M-7 1 0 -5 7 1M-5 6 0 2 5 6" fill="none" stroke="var(--arc-art-yellow-69)" strokeWidth="3"/>
    </g>)}
    <g transform={`translate(${c.cup} ${cup})`}>
      <ellipse rx="12" ry="3.8" fill="var(--arc-art-sky-5)"/>
      <path d="M0 0V-56" stroke="var(--arc-art-sky-18)" strokeWidth="4"/>
      <path d="M0 0V-56" stroke="var(--arc-art-gray-2)" strokeWidth="2.5"/>
      <path d="M0 -55 Q-13 -61 -34 -47 Q-19 -48 0 -36Z" fill="var(--arc-art-red-14)" stroke="var(--arc-art-amber-62)" strokeWidth="1.5"/>
      <circle cy="-57" r="3" fill="var(--arc-art-yellow-64)"/>
    </g>
  </g>
})
