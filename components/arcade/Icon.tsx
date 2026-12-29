import type { ReactNode } from "react"
const shapes = {
  create:<path d="M12 5v14M5 12h14"/>,
  play: <path fill="currentColor" d="M7 4L20 12L7 20Z"/>,
  game: <><path d="M8 5h8c4 0 5 5 6 12 0 2-2 4-4 2l-3-3H9l-3 3c-2 2-4 0-4-2C3 10 4 5 8 5Z"/><path d="M6 11h4m-2-2v4m7-1v.1M18 10v.1"/></>,
  library: <path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z"/>,
  x: <path d="M6 6l12 12M6 18L18 6"/>,
  more:<path d="M5 12h.05m6.95 0h.05M19 12h.05" strokeWidth="3.6"/>,
  volume:<path d="M11 4L6 9H3v6h3l5 5Zm4 4q4 4 0 8m3-11q7 7 0 14"/>,
  mute:<path d="M11 4L6 9H3v6h3l5 5Zm5 5l6 6m-6 0l6-6"/>,
  sliders:<path d="M3 7h3m5 0h10M3 17h10m5 0h3M6 7a2.5 2.5 0 1 1 0 .1M13 17a2.5 2.5 0 1 1 0 .1"/>,
  expand:<path d="M3 10V3h7M14 3h7v7M21 14v7h-7m-4 0H3v-7"/>,
  compact:<path d="M3 9h6V3m6 0v6h6m0 6h-6v6m-6 0v-6H3"/>,
  trophy:<path d="M6 3H18V9a6 6 0 1 1-12 0Zm6 12v6M7 21h10M5 5H2v1q0 5 4 5M19 5h3v1q0 5-4 5"/>,
  minus:<path d="M4 13h16"/>,
  down:<path d="M6 9l6 6 6-6"/>,
  back:<path d="M20 12H4m7-7-7 7 7 7"/>,
  heart:<path d="M12 21L3 12C-2 4 8 1 12 7c4-6 14-3 9 5Z"/>,
  download:<path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5"/>,
  move:<path d="M12 3v18M3 12h18M9 6l3-3 3 3m0 12-3 3-3-3m-3-3-3-3 3-3m12 0 3 3-3 3"/>,
  lock:<path d="M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3"/>,
  check:<path d="M4 12l5 5L20 6"/>,
} satisfies Record<string, ReactNode>
export type ArcadeGlyph=keyof typeof shapes
export function Icon({name,fill=false}:{name:ArcadeGlyph;fill?:boolean}){
  return <svg width="18" height="18" viewBox="0 0 24 24" fill={fill?"currentColor":"none"} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{shapes[name]}</svg>
}
