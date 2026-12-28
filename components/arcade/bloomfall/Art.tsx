import "../art-palette.css"
import type { BloomPiece } from "./contract"
import styles from "./Art.module.css"

type Artwork = { prefix: string }

const ink = "var(--arc-art-violet-5)"
const spark = "M0 -10 Q1 -1 9 0 Q1 1 0 10 Q-1 1 -9 0 Q-1 -1 0 -10Z"

// Each spirit is drawn once per board. The 49 game cells only reference
// these definitions, including the highlights and the power indicators.
const bodies = [
  {
    // A flickering flame with two distinct tips.
    shape: "M48 89 C23 89 6 72 9 51 Q11 36 23 24 Q22 39 30 35 Q43 29 42 6 Q56 11 63 29 Q68 31 73 18 C93 47 94 87 48 89Z",
    paint: ["var(--arc-art-yellow-21)", "var(--arc-art-orange-25)", "var(--arc-art-red-28)", "var(--arc-art-rose-18)", "var(--arc-art-rose-13)"],
    edge: "var(--arc-art-amber-42)",
    shine: <path d="M37 33 Q45 26 46 18 Q53 27 44 34 Q33 42 37 33Z" />,
  },
  {
    // A two-leaf sprout and its plump seed.
    shape: "M8 57 C8 31 25 20 47 28 C70 19 88 34 88 57 C88 82 71 91 47 91 C24 91 8 81 8 57Z",
    paint: ["var(--arc-art-lime-10)", "var(--arc-art-green-10)", "var(--arc-art-green-7)", "var(--arc-art-jade-9)", "var(--arc-art-jade-5)"],
    edge: "var(--arc-art-lime-8)",
    shine: <path d="M24 37 C36 29 40 37 31 43 Q22 51 18 46 Q16 42 24 37Z" />,
  },
  {
    // A drop swept to one side by the wind.
    shape: "M50 89 C26 89 9 75 10 54 C11 39 25 32 41 13 Q48 4 54 8 C72 20 86 41 86 58 C86 76 72 89 50 89Z",
    paint: ["var(--arc-art-teal-44)", "var(--arc-art-teal-25)", "var(--arc-art-sky-42)", "var(--arc-art-blue-45)", "var(--arc-art-blue-35)"],
    edge: "var(--arc-art-teal-34)",
    shine: <path d="M36 28 C41 25 47 29 41 35 C34 43 23 49 23 41 Q24 36 36 28Z" />,
  },
  {
    // Rounded shooting star.
    shape: "M40 11 Q48 -1 56 11 L68 27 L86 31 Q99 34 90 46 L78 61 L79 79 Q79 91 67 86 L48 78 L29 86 Q17 91 17 79 L18 61 L6 46 Q-3 34 10 31 L28 27Z",
    paint: ["var(--arc-art-yellow-103)", "var(--arc-art-yellow-37)", "var(--arc-art-yellow-1)", "var(--arc-art-amber-8)", "var(--arc-art-orange-14)"],
    edge: "var(--arc-art-yellow-43)",
    shine: <ellipse cx="39" cy="24" rx="5" ry="10" transform="rotate(39 39 24)" />,
  },
  {
    // A kitten with a crescent-shaped forehead.
    shape: "M11 45 L9 15 Q8 2 20 9 L37 21 Q48 18 59 21 L76 9 Q88 2 87 15 L85 45 Q89 53 89 60 C89 78 73 88 48 88 C23 88 7 78 7 60 Q7 53 11 45Z",
    paint: ["var(--arc-art-magenta-33)", "var(--arc-art-magenta-29)", "var(--arc-art-violet-52)", "var(--arc-art-violet-43)", "var(--arc-art-violet-35)"],
    edge: "var(--arc-art-magenta-31)",
    shine: <ellipse cx="35" cy="33" rx="10" ry="5.6" transform="rotate(-17 35 33)" />,
  },
] as const

function Eye({ x, y, wink = false }: { x: number; y: number; wink?: boolean }) {
  return wink ? (
    <path d={`M${x - 6} ${y + 2.5}q6 -10 12 0`} fill="none" stroke={ink} strokeWidth="5.5" strokeLinecap="round" />
  ) : (
    <g transform={`translate(${x} ${y})`}>
      <ellipse rx="6.2" ry="8" fill={ink} />
      <ellipse cx="-1.6" cy="-3.2" rx="2.4" ry="2.2" fill="var(--arc-art-gray-2)" />
      <circle cx="2" cy="4" r="1.5" fill="var(--arc-art-indigo-42)" />
    </g>
  )
}

function Face({ color }: { color: number }) {
  const y = [54, 59, 55, 47, 53][color]
  return (
    <g transform={`translate(48 ${y})`}>
      <g fill={color === 0 || color === 4 ? "var(--arc-art-rose-38)" : "var(--arc-art-red-45)"} opacity=".87">
        <ellipse cx="-23" cy="10" rx="6.7" ry="3.9" />
        <ellipse cx="23" cy="10" rx="6.7" ry="3.9" />
      </g>
      <Eye x={-15} y={0} wink={color === 1} />
      <Eye x={15} y={0} wink={color === 1 || color === 3} />
      {color === 0 && (
        <g>
          <path fill={ink} d="M-7 6 Q0 8 7 6 Q6 17 0 17 Q-6 17 -7 6Z" />
          <path fill="var(--arc-art-rose-36)" d="M-4 14 Q0 10 4 14 Q0 18 -4 14Z" />
        </g>
      )}
      {color === 2 && <ellipse cy="10" rx="4" ry="4.8" fill={ink} />}
      {(color === 1 || color === 3) && (
        <path d="M-5 7 Q0 15 5 7" fill="none" stroke={ink} strokeWidth="4.6" strokeLinecap="round" />
      )}
      {color === 4 && (
        <path d="M-8 8 Q-5 15 0 8 Q5 15 8 8" fill="none" stroke={ink} strokeWidth="4" strokeLinecap="round" />
      )}
    </g>
  )
}

function SpiritDef({ prefix, color }: Artwork & { color: number }) {
  const { paint, edge, shape, shine } = bodies[color]
  const id = `${prefix}-spirit-${color}`
  return (
    <>
      <linearGradient id={`${id}-fill`} x1="30%" y1="0%" x2="46%" y2="100%">
        {paint.map((stop, i) => <stop key={stop} stopColor={stop} offset={i / 4} />)}
      </linearGradient>
      <g id={id} strokeLinejoin="round">
        <path d={shape} transform="translate(0 2)" stroke="var(--arc-art-indigo-5)" strokeWidth="8" opacity=".82" />
        <path d={shape} fill={`url(#${id}-fill)`} stroke={edge} strokeWidth="3.8" />
        <path d={shape} transform="translate(48 48) scale(.91) translate(-48 -48)" fill="none" stroke="var(--arc-art-gray-2)" strokeWidth="2" opacity=".22" />
        {color === 1 && (
          <g strokeWidth="3" stroke="var(--arc-art-jade-7)">
            <path d="M47 29 Q25 27 24 10 Q43 5 47 29Z" fill="var(--arc-art-lime-7)" />
            <path d="M47 30 Q43 8 65 4 Q71 24 47 30Z" fill="var(--arc-art-lime-1)" />
            <path d="M47 28 57 16" stroke="var(--arc-art-green-6)" strokeLinecap="round" />
          </g>
        )}
        {color === 4 && (
          <path fill="var(--arc-art-rose-34)" stroke="var(--arc-art-rose-40)" strokeWidth="2" d="M17 33 16 16 30 26Z M79 33 80 16 66 26Z" />
        )}
        <g fill="var(--arc-art-gray-2)" opacity=".78">
          {shine}
          {color !== 0 && <circle cx={color === 3 ? 22 : 19} cy={color === 3 ? 40 : 53} r="2.7" />}
          {color === 0 && <ellipse cx="22" cy="48" rx="4" ry="6" transform="rotate(18 22 48)" />}
        </g>
        <Face color={color} />
      </g>
    </>
  )
}

function Powers({ prefix }: Artwork) {
  return (
    <>
      <linearGradient id={`${prefix}-spectrum`} x1="0%" y1="0%" x2="95%" y2="100%">
        <stop stopColor="var(--arc-art-magenta-27)" />
        <stop offset=".18" stopColor="var(--arc-art-rose-32)" />
        <stop offset=".35" stopColor="var(--arc-art-yellow-8)" />
        <stop offset=".5" stopColor="var(--arc-art-green-12)" />
        <stop offset=".65" stopColor="var(--arc-art-teal-20)" />
        <stop offset=".8" stopColor="var(--arc-art-indigo-41)" />
        <stop offset="1" stopColor="var(--arc-art-magenta-26)" />
      </linearGradient>
      <g id={`${prefix}-row`}>
        <path d="M9 48H87" stroke="var(--arc-art-yellow-98)" strokeWidth="10" />
        <path d="M3 48 19 30V66Z M93 48 77 30V66Z" fill="var(--arc-art-amber-21)" stroke="var(--arc-art-rose-8)" strokeWidth="5" strokeLinejoin="round" />
      </g>
      <g id={`${prefix}-arrow`}>
        <path d="M3 48 18 31V65Z M93 48 78 31V65Z" fill="var(--arc-art-gray-1)" stroke="var(--arc-art-yellow-9)" strokeLinejoin="round" strokeWidth="2.6" />
      </g>
      <g id={`${prefix}-nova`}>
        <path
          d="M48 2 58 22 82 12 77 37 95 48 76 58 84 83 59 76 48 95 37 76 12 83 20 58 1 48 20 37 14 12 38 22Z"
          stroke="var(--arc-art-yellow-51)" strokeWidth="3.5" fill="var(--arc-art-amber-17)" strokeLinejoin="round"
        />
        <path d="M48 9 54 26 74 21 66 40 86 48 66 55 74 75 54 69 48 87 41 69 21 75 30 55 10 48 30 40 21 21 41 26Z" fill="var(--arc-art-yellow-105)" />
      </g>
      <g id={`${prefix}-prism`}>
        <path
          d="M6 22 29 4H67L90 22 94 52 48 93 2 52Z"
          stroke="var(--arc-art-magenta-35)" strokeWidth="4" fill={`url(#${prefix}-spectrum)`} strokeLinejoin="round"
        />
        <path
          d="M6 22 48 74 90 22 M2 52 35 48 29 4 M94 52 61 48 67 4 M48 74V93"
          stroke="white" opacity=".8" strokeWidth="3" fill="none"
        />
      </g>
    </>
  )
}

function Bug({ prefix }: Artwork) {
  return (
    <>
      <radialGradient id={`${prefix}-glow`}>
        <stop stopColor="var(--arc-art-yellow-107)" />
        <stop offset=".4" stopColor="var(--arc-art-yellow-36)" />
        <stop offset="1" stopColor="var(--arc-art-amber-11)" stopOpacity="0" />
      </radialGradient>
      <radialGradient id={`${prefix}-light`} cx=".45" cy=".35" r=".65">
        <stop stopColor="white" />
        <stop offset=".55" stopColor="var(--arc-art-yellow-87)" />
        <stop offset="1" stopColor="var(--arc-art-amber-7)" />
      </radialGradient>
      <g id={`${prefix}-fly`}>
        <circle cx="48" cy="50" r="48" fill={`url(#${prefix}-glow)`} />
        <g stroke="var(--arc-art-rose-2)" strokeWidth="4">
          <path
            fill="var(--arc-art-lime-14)"
            d="M36 58C15 61 -2 39 7 28Q24 11 36 58ZM60 58C81 61 98 39 89 28Q72 11 60 58Z"
          />
          <path d="M48 31 Q42 13 32 10M48 31Q54 13 64 10" fill="none" strokeLinecap="round" />
          <ellipse cx="48" cy="60" rx="25" ry="29" fill={`url(#${prefix}-light)`} />
        </g>
        <ellipse cx="48" cy="35" rx="21" ry="16" fill="var(--arc-art-magenta-6)" />
        <g fill="var(--arc-art-yellow-100)">
          <circle cx="40" cy="35" r="4" />
          <circle cx="56" cy="35" r="4" />
          <path d={spark} transform="translate(48 67) scale(1.25)" />
        </g>
      </g>
    </>
  )
}

function Companion({ prefix }: Artwork) {
  return (
    <>
      <linearGradient id={`${prefix}-mint`} x1=".2" y1="0" x2=".6" y2="1">
        <stop stopColor="var(--arc-art-jade-33)" />
        <stop offset=".37" stopColor="var(--arc-art-jade-22)" />
        <stop offset="1" stopColor="var(--arc-art-teal-13)" />
      </linearGradient>
      <linearGradient id={`${prefix}-mask`} x1=".3" y1="0" x2=".55" y2="1">
        <stop stopColor="var(--arc-art-blue-30)" />
        <stop offset="1" stopColor="var(--arc-art-blue-5)" />
      </linearGradient>
      <g id={`${prefix}-ninja`} strokeLinejoin="round">
        <g transform="rotate(-6 50 50)">
          <path d="M30 33 9 16 11 32 4 41 32 46" fill="var(--arc-art-jade-10)" stroke="var(--arc-art-sky-9)" strokeWidth="3" />
          <path d="M33 35 4 40 16 47 7 57 34 49" fill="var(--arc-art-jade-21)" stroke="var(--arc-art-sky-9)" strokeWidth="3" />
          <g fill="var(--arc-art-blue-9)">
            <ellipse cx="32" cy="78" rx="11" ry="12" />
            <ellipse cx="72" cy="78" rx="11" ry="12" />
          </g>
          <path
            d="M19 36 17 10 Q16 3 23 7 L37 16 Q53 11 67 16 L82 7 Q89 2 88 12 L85 36 Q90 47 88 59 Q86 85 53 85 Q19 85 17 57 Q15 44 19 36Z"
            stroke="var(--arc-art-blue-2)" strokeWidth="4" fill={`url(#${prefix}-mask)`}
          />
          <path d="M24 24 22 13 34 21Z M72 21 83 13 81 24Z" fill="var(--arc-art-sky-39)" />
          <path d="M21 53Q25 70 52 70Q79 70 85 53Q82 81 53 81Q24 81 21 53Z" fill="var(--arc-art-jade-18)" />
          <path
            d="M22 45 Q24 31 39 31H65Q82 31 83 47Q84 65 65 65H41Q20 65 22 45Z"
            fill="var(--arc-art-amber-64)"
          />
          <path d="M19 24Q52 19 85 24V37Q52 33 19 37Z" stroke="var(--arc-art-blue-19)" strokeWidth="2" fill={`url(#${prefix}-mint)`} />
          <path d="M24 26Q47 23 81 25" stroke="var(--arc-art-jade-34)" strokeWidth="1.7" fill="none" />
          <path d="M53 17 64 28 53 39 42 28Z" fill="var(--arc-art-amber-32)" stroke="var(--arc-art-amber-1)" strokeWidth="1.5" />
          <path d="M53 17 53 28 42 28Z" fill="var(--arc-art-yellow-74)" />
          <path d="M53 39 53 28 64 28Z" fill="var(--arc-art-amber-6)" />
          <g fill="var(--arc-art-red-43)">
            <circle cx="30" cy="54" r="3.3" />
            <circle cx="75" cy="54" r="3.3" />
          </g>
          <Eye x={38} y={47} />
          <Eye x={67} y={47} />
          <path d="M48 55Q53 62 57 55" stroke={ink} strokeWidth="3.2" fill="none" strokeLinecap="round" />
        </g>
      </g>
    </>
  )
}

/** Mount once above all artwork for this game, with a unique, stable prefix. */
export function BloomArtDefs({ prefix }: Artwork) {
  return (
    <svg className={styles.defs} aria-hidden="true" focusable="false" width="0" height="0">
      <defs>
        {bodies.map((_, color) => <SpiritDef key={color} prefix={prefix} color={color} />)}
        <Powers prefix={prefix} />
        <Bug prefix={prefix} />
        <Companion prefix={prefix} />
      </defs>
    </svg>
  )
}

const sizeByPower = {
  none: 1,
  row: 0.79,
  column: 0.79,
  nova: 0.71,
  prism: 0.69,
}

export function Spirit({ prefix, color, special }: Artwork & BloomPiece) {
  const scale = sizeByPower[special]
  const line = special === "row" || special === "column"
  const rotation = special === "column" ? "rotate(90 48 48)" : undefined
  return (
    <svg viewBox="0 0 96 96" className={styles.art} aria-hidden="true" focusable="false">
      {special !== "none" && (
        <use transform={rotation} href={`#${prefix}-${line ? "row" : special}`} />
      )}
      <use
        transform={special === "none" ? undefined : `translate(48 ${special === "prism" ? 41 : 48}) scale(${scale}) translate(-48 -48)`}
        href={`#${prefix}-spirit-${color}`}
      />
      {line && <use transform={rotation} href={`#${prefix}-arrow`} />}
    </svg>
  )
}

export function Firefly({ prefix }: Artwork) {
  return (
    <svg viewBox="0 0 96 96" className={styles.art} aria-hidden="true" focusable="false">
      <use href={`#${prefix}-fly`} />
    </svg>
  )
}

export function Ninja({ prefix, charged }: Artwork & { charged: boolean }) {
  return (
    <svg viewBox="0 0 96 96" className={styles.art} aria-hidden="true" focusable="false">
      {charged && <circle cx="48" cy="48" r="48" fill={`url(#${prefix}-glow)`} className={styles.charged} />}
      <use href={`#${prefix}-ninja`} />
      {charged && (
        <g fill="var(--arc-art-yellow-50)" stroke="var(--arc-art-amber-10)" strokeWidth="1.5" className={styles.sparkle}>
          <path d={spark} transform="translate(24 15)" />
          <path d={spark} transform="translate(86 53) scale(.8)" />
          <path d={spark} transform="translate(16 73) scale(.65)" />
        </g>
      )}
    </svg>
  )
}
