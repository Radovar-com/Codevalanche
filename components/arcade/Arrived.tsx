"use client"

import { useEffect } from "react"

/** Beside a game that loads on demand: tells when the game is really on screen. */
export function Arrived({ tell }: { tell: () => void }) {
  // Once, when the game arrives. What it calls reads the moment by itself.
  useEffect(() => { tell() }, [])
  return null
}
