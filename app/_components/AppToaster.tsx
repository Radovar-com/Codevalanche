"use client"

import dynamic from "next/dynamic"
import { useEffect, useState } from "react"
import { createPortal } from "react-dom"

const SonnerToastHost = dynamic(
  () => import("./SonnerToastHost").then((mod) => mod.SonnerToastHost),
  { ssr: false },
)

// The single toast mount for the app chrome (WO-007: one toast authority).
export function AppToaster() {
  const [target, setTarget] = useState<HTMLElement | null>(null)
  useEffect(() => { setTarget(document.body) }, [])
  // The fullscreen Studio layer is a stacking context. Notifications must
  // share the root portal layer with modal dialogs for their actions to work.
  return target ? createPortal(<SonnerToastHost />, target) : null
}
