"use client"

import { useId, useState } from "react"
import { ShowMore, useClampedText } from "./show-more"

/** A plain message preview. Keep its original words available without opening another surface. */
export function ClampedMessage({ children, showAllLabel, showLessLabel }: {
  children: string
  showAllLabel: string
  showLessLabel: string
}) {
  const [expanded, setExpanded] = useState<string | null>(null)
  const open = expanded === children
  const id = useId()
  const { ref, overflows } = useClampedText(open, children)
  return <div className="min-w-0">
    <div id={id} ref={ref} data-slot="clamped-message" data-open={open ? "" : undefined} dir="auto"
      className="cv-clamped [--cv-clamp-size:3lh] whitespace-pre-wrap [overflow-wrap:anywhere] [unicode-bidi:plaintext]">{children}</div>
    {open || overflows ? <ShowMore open={open} aria-controls={id} className="underline underline-offset-2"
      onClick={() => setExpanded(open ? null : children)}>{open ? showLessLabel : showAllLabel}</ShowMore> : null}
  </div>
}
