import type { CSSProperties } from "react"
import { outline } from "./icon"

const frames = ["·", "✢", "✶", "✻", "✽", "✻", "✶", "✢"]

export const workingVerbDrawing = outline(
  <g fill="currentColor" stroke="none" aria-hidden="true">
    {frames.map((frame, index) => <text key={index} x="12" y="12" textAnchor="middle" dominantBaseline="central"
      className="cv-working-verb__frame" fontSize="21" data-rest={index === 3 ? "" : undefined}
      style={{ "--cv-working-verb-frame": index } as CSSProperties}>{frame}</text>)}
  </g>,
)
