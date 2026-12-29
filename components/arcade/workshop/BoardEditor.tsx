"use client"

import { useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { gameCopy } from "../gameLocale.ts"
import type { ArcadeTranslator } from "../i18n.ts"
import { turnBoard, type BoardTurn } from "./boardTurn.ts"
import type { Creation } from "./collection"
import { collectionText } from "./collectionText"
import { parseAnyGame, paintV2, type CraftedGame } from "./engine.ts"
import { paint } from "./engine-art.ts"
import s from "./BoardEditor.module.css"

const variations = {
  flip: "workshop.flip",
  rotate: "workshop.rotate",
  save: "workshop.save",
  reset: "workshop.reset",
} as const

type BoardTurnProps = {
  game: Creation
  locale: string
  translate: ArcadeTranslator
  disabled: boolean
  change: (candidate?: CraftedGame) => void
  onCopy?: (source: Creation, spec: CraftedGame) => void
}

/** Draws only the starting board, with the same art as Player. No input
 *  listeners, sound, saved progress, autoplay or second game session. */
export function BoardEditor({ game, locale, translate, disabled, change, onCopy }: BoardTurnProps) {
  const words = gameCopy(locale, variations)
  const [draft, setDraft] = useState<CraftedGame>()
  const [notice, setNotice] = useState<"none" | "unsolvable">("none")
  const [page, setPage] = useState(0)
  const spec = draft ?? game.spec
  const levels = spec.version === 2 ? spec.levels : [spec]
  const index = Math.min(page, levels.length - 1)
  const level = levels[index]
  function update(next?: CraftedGame) {
    const result = next && JSON.stringify(next) !== JSON.stringify(game.spec) ? next : undefined
    setNotice("none")
    setDraft(result)
    change(result)
  }
  function transform(how: BoardTurn) {
    const board = turnBoard(level.board, how)
    const next = spec.version === 1 ? { ...spec, board } :
      { ...spec, levels: spec.levels.map((item, n) => n === index ? { ...item, board } : item) }
    try { update(parseAnyGame(JSON.stringify(next))) }
    catch { setNotice("unsolvable") }
  }
  const art = useMemo(() => spec.version === 2 ? paintV2(spec) : paint(spec), [spec])
  const cells: Record<string, string> = {
    "@": art.avatar, "#": art.wall, "!": level.mechanic === "avoid" ? art.sentry : art.spike, E: art.door, "*": art.star,
    ..."portal" in art ? { P: art.portal, S: art.switchOff, D: art.barrier, B: art.box } : {},
  }
  return <div className={s.preview}>
    <div role="img" aria-label={spec.title} data-testid="arcade-workshop-preview" dir="ltr" className={s.map}>
      <img className={s.scene} alt="" src={art.background} draggable={false}/>
      {Array.from(level.board.join("")).map((mark, i) => <span data-mark={mark} key={i}>
        {cells[mark] && <img alt="" src={cells[mark]} draggable={false}/>}
      </span>)}
    </div>
    {levels.length > 1 && <div className={s.levels}>{levels.map((_, n) => <Button variant="outline" size="xs" type="button"
      key={n} aria-pressed={n === index} aria-label={translate("arcade.scores.level", { level: n + 1 })}
      onClick={() => setPage(n)}>{translate.number(n + 1)}</Button>)}</div>}
    {onCopy && <div className={s.levels}>
      <Button variant="outline" size="xs" type="button" data-testid="workshop-rotate"
        disabled={disabled} onClick={() => transform("rotate")}>{words.rotate}</Button>
      <Button variant="outline" size="xs" type="button" data-testid="workshop-mirror"
        disabled={disabled} onClick={() => transform("flip")}>{words.flip}</Button>
    </div>}
    {notice === "unsolvable" && <span role="alert">{collectionText(locale).invalid}</span>}
    {onCopy && draft && <div className={s.levels}>
      <Button variant="ghost" size="xs" type="button" data-testid="workshop-revert"
        disabled={disabled} onClick={() => update()}>{words.reset}</Button>
      <Button variant="default" size="xs" type="button" data-testid="workshop-save-copy"
        disabled={disabled} onClick={() => onCopy(game, draft)}>{words.save}</Button>
    </div>}
  </div>
}
