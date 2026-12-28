"use client"

import { useMemo } from "react"
import { parseAnyGame, paintV2, type CraftedGame } from "./engine.ts"
import { paint } from "./engine-art.ts"
import css from "./GameCover.module.css"

export function checkedGame(input: CraftedGame) {
  try { return parseAnyGame(JSON.stringify(input)) } catch { return null }
}

export function GameCover({ game }: { game: CraftedGame }) {
  const src = useMemo(() => {
    const safe = checkedGame(game)
    return safe ? (safe.version === 2 ? paintV2(safe) : paint(safe)).cover : null
  }, [game])
  return src ? <img src={src} className={css.picture} alt="" draggable={false}/> : null
}
