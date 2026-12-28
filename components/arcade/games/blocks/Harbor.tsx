import "../../art-palette.css"
import { useId } from "react"

export function Harbor() {
  const id = useId()
  return (
    <svg viewBox="0 0 360 360" width="100%" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={id + "sky"} x2="0" y2="1">
          <stop stopColor="var(--arc-art-red-39)" />
          <stop offset=".5" stopColor="var(--arc-art-orange-36)" />
          <stop offset="1" stopColor="var(--arc-art-yellow-28)" />
        </linearGradient>
        <linearGradient id={id + "sea"} x2="0" y2="1">
          <stop stopColor="var(--arc-art-rose-25)" />
          <stop offset=".18" stopColor="var(--arc-art-indigo-34)" />
          <stop offset=".5" stopColor="var(--arc-art-blue-24)" />
          <stop offset="1" stopColor="var(--arc-art-blue-8)" />
        </linearGradient>
      </defs>
      <path fill={"url(#" + id + "sky)"} d="M0 0h360v68H0z"/>
      <circle cx="278" cy="48" r="36" fill="var(--arc-art-amber-50)" opacity=".45"/>
      <circle cx="278" cy="48" r="26" fill="var(--arc-art-yellow-46)"/>
      <path fill="var(--arc-art-yellow-45)" opacity=".7" d="M0 22h19q3-6 10-4 5-7 12-1l6 1 11 4zm52 12h69l-11-3-7 1q-6-10-15-5-7-10-18 2l-6-1zm175-19h46l-10-3-6 1q-5-8-12-2-6-1-18 4zm68 15h65V18l-14 3q-11-6-19 4l-10-1z"/>
      <path fill="var(--arc-art-red-35)" d="M0 41l14-4 11 4 14-7 30 17 10-5 25 10 5-2 37 9H0zm211 21 25-8 9 2 11-7 6 3 19-9 13 3 23-10 10 2 33-11v37z"/>
      <path fill="var(--arc-art-rose-23)" d="M0 45l16 5 10-3 32 9 16-2 21 6 42 4H0zm222 19 29-8 10 2 13-4 14 2 11-6 21 2 11-5 29-6v25z"/>
      <path fill="var(--arc-art-magenta-20)" d="M0 50l24 7 8-2 24 6 14-2 59 7H0zm234 16 31-4 8-3 8 2 19-4 17 3 43-12v20z"/>
      <path fill={"url(#" + id + "sea)"} d="M0 65h360v295H0z"/>
      <path fill="var(--arc-art-orange-35)" d="M0 65h360v1H0zm195 3h103l-17 2h-84zm42 4h35l-4 2h-27zm-198-3h58l-9 2H46z"/>
      <g fill="var(--arc-art-indigo-26)">
        <path d="M0 49l8 3 8 1 7 4 24-1 16 5 7 6H0z"/>
        <path d="M14 56l5-30h14l5 31z"/>
        <path fill="var(--arc-art-yellow-48)" d="M16 54l5-27h10l5 27z"/>
        <path fill="var(--arc-art-red-20)" d="M19 36l13-3 1 6-15 4zm-3 15 19-5 1 8H16z"/>
        <path d="M17 25h18v3H17zm2-9h14v10H19zm-3 1 10-9 10 9zM25 6h2v5h-2zm-1 39h4v11h-4z"/>
        <path fill="var(--arc-art-amber-35)" d="M21 19h10v6H21z"/>
        <path fill="var(--arc-art-yellow-101)" d="M23 20h5v5h-5z"/>
        <path fill="var(--arc-art-yellow-78)" opacity=".46" d="M30 21l78-10v20L30 23z"/>
        <path d="M36 55V44l10-6 9 6v13z"/>
        <path fill="var(--arc-art-orange-28)" d="M38 46h14v10H38z"/>
        <path d="M41 48h4v8h-4zm7 0h2v3h-2z"/>
      </g>
      <g transform="translate(296 27)">
        <path stroke="var(--arc-art-violet-28)" strokeWidth="1.5" fill="none" d="M26 27V0m0 7 17 18M26 9 9 26"/>
        <path fill="var(--arc-art-red-12)" d="M26 0l14 3-14 4z"/>
        <path fill="var(--arc-art-indigo-23)" d="M0 27l18 1V16h15v-5h6v17h14l-4 9H10z"/>
        <path fill="var(--arc-art-amber-59)" d="M16 27V16h16v11z"/>
        <path fill="var(--arc-art-indigo-27)" d="M14 15h20v3H14zm4 5h4v4h-4zm6 0h4v4h-4z"/>
        <path fill="var(--arc-art-red-29)" d="M1 27h50v4H6z"/>
        <circle fill="none" stroke="var(--arc-art-yellow-59)" strokeWidth="2" cx="38" cy="30" r="3"/>
        <path stroke="var(--arc-art-yellow-54)" strokeWidth="1.4" d="M7 38h43m-22 4h27m-20 4h9"/>
      </g>
      <path fill="none" stroke="var(--arc-art-magenta-17)" strokeWidth="1.9" strokeLinecap="round" d="M83 11q6-1 9 4 1-5 7-6m8 11q5-1 7 3 2-4 6-4m112 12q6-1 9 4 2-5 8-6"/>
      <g fill="var(--arc-art-orange-32)" opacity=".6">
        <path d="M4 71h23l-9 2H4zm13 7h20l-7 2H12zm-8 8h13l6 2H6zm5 12h18l-9 2H12zm3 14h6l6 2H12zm308-32h33v2h-20zm5 6h18l5 2h-24zm12 8h16l-2 2h-10zm-13 9h15v2h-10z"/>
      </g>
      <g fill="none" stroke="var(--arc-art-violet-58)" strokeWidth="1.6" opacity=".48" strokeLinecap="round">
        <path d="M1 128h12m8 4h9m-19 33h14m-8 4h5m-24 35h17m4 10h11m-30 41h26m-20 6h10m-3 48h15m-4 4h4m-18 27h8M332 124h21m-16 4h7m8 25h9m-26 20h11m-5 5h20m-32 44h12m10 3h6m-20 31h9m-18 18h18m4 5h10m-20 52h15"/>
      </g>
      <g fill="var(--arc-art-blue-7)">
        <path d="M0 174h20v10H0zm11-11h7v36l-3 4-4-4zM360 232h-20v9h20zm-10-11h-7v35l3 4 4-4z"/>
        <path fill="var(--arc-art-orange-19)" d="M0 171h21v4H0zm10-9h9v4h-9zm329 67h21v4h-21zm3-10h9v4h-9z"/>
        <path fill="var(--arc-art-amber-41)" d="M9 168h11v2H9zm332 57h11v2h-11z"/>
      </g>
    </svg>
  )
}
