"use client"

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import type { ArcadeTitleId } from "./api.ts"
import { cover, order, shots } from "./catalog"
import { useDay } from "./daily"
import { openDaily } from "./daily/model.ts"
import { dailyText } from "./daily/text.ts"
import { gameCopy } from "./gameLocale.ts"
import { dailyGuide, libraryGuide, madeGuide, type GameGuide } from "./gameGuide.ts"
import { GameReel, type GameSlide } from "./GameReel"
import { arcadeShell, type ArcadeTranslator } from "./i18n.ts"
import { Icon } from "./Icon"
import type { ArcadeOrigin } from "./page"
import { createGameSlot, type ArcadeStorage } from "./storage.ts"
import { savePlayable, type Creation } from "./workshop/collection"
import { collectionText } from "./workshop/collectionText"
import { restoreGame, restoreGameV2 } from "./workshop/engine.ts"
import { GameCover } from "./workshop/GameCover"
import { PlayedBoard } from "./workshop/SelfPlay"
import type { ArcadePageCopy } from "./workshop/templates.ts"
import s from "./GamePage.module.css"
import shell from "./Arcade.module.css"
import p from "./Page.module.css"

export type ArcadeItem = { type: "lib"; id: ArcadeTitleId } | { type: "made"; id: string } | { type: "daily" }

type Stage = "fresh" | "saved" | "done"
const text = { how: "bloomfall.help", again: "bloomfall.again", campaign: "workshop.campaign" } as const

type AboutGame = {
  copy: ArcadePageCopy
  t: ArcadeTranslator
  locale: string
  names: Record<ArcadeTitleId, string>
  open: (id: ArcadeTitleId) => void
}
type GameFacts = readonly (readonly [string, string])[]

/** What every game's page has, whatever made the game. */
function Page({ copy, t, locale, names, open, title, slides, about, label, start, facts, guide, after, children }: AboutGame & {
  title: string
  slides: readonly GameSlide[]
  about: string
  label: string
  start: () => void
  facts: GameFacts
  guide: GameGuide
  /** The library game this page belongs to: the four games offered below come after it. */
  after?: ArcadeTitleId
  children?: ReactNode
}) {
  const play = useRef<HTMLButtonElement>(null)
  useEffect(() => { play.current?.focus({ preventScroll: true }) }, [])
  const from = after ? order.indexOf(after) + 1 : 0
  const more = [...order, ...order].slice(from, from + 4)
  return <div className={s.page} data-testid="arcade-game-page">
    <div className={s.top}>
      <GameReel slides={slides} copy={copy} label={title}/>
      <div className={s.info}>
        <p>{about}</p>
        <Button type="button" ref={play} className={s.play} data-testid="game-page-play" onClick={start}><Icon name="play"/>{label}</Button>
        <dl className={s.facts}>{facts.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
      </div>
    </div>
    <div className={s.columns}>
      <section className={s.text}><h3>{gameCopy(locale, text).how}</h3><p>{guide.how}</p></section>
      <section className={s.text}><h3>{copy.controls}</h3>
        <ul className={s.keys}>{guide.controls.map(control => {
          const keys = "gesture" in control ? [copy.gestures[control.gesture]] : control.keys
          return <li key={keys.join(" ")}><span dir="ltr">{keys.map(key => <Kbd key={key}>{key}</Kbd>)}</span>{control.does}</li>
        })}</ul></section>
      {children}
    </div>
    <section className={p.section} data-testid="arcade-more-games"><h3>{copy.moreGames}</h3>
      <div className={s.more}>{more.map(id => <article key={id} className={shell.tile}>
        <Button variant="native" size="unstyled" type="button" data-more={id} onClick={() => open(id)}>
          <span className={shell.poster}><img src={cover(id)} alt=""/></span>
          <span className={shell.tileName}><b>{names[id]}</b></span><p>{t(`arcade.blurb.${id}`)}</p>
        </Button></article>)}</div></section>
  </div>
}

const DAY = 86_400_000
/** Counted in the person's own days: yesterday evening is yesterday, not today. */
function lastPlayed(at: number, locale: string) {
  const start = (value: number) => new Date(value).setHours(0, 0, 0, 0)
  return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(Math.min(0, Math.round((start(at) - start(Date.now())) / DAY)), "day")
}
function playFacts({ copy, t, locale }: AboutGame, best: number, played: number | undefined, stage: Stage): GameFacts {
  const seen = played ? lastPlayed(played, t.formattingLocale) : stage === "fresh" && !best ? "–" : ""
  return [
    [collectionText(locale).record, best > 0 ? t.number(best) : "–"],
    // A game played before dates were kept has a score and no date: nothing false is said about it.
    ...seen ? [[t("arcade.library.last"), seen]] as const : [],
    [copy.progress, copy.stages[stage === "fresh" ? 0 : stage === "saved" ? 1 : 2]],
  ]
}

export function LibraryPage({ id, best, played, storage, profileKey, start, ...page }: AboutGame & {
  id: ArcadeTitleId
  best: number
  played?: number
  storage?: ArcadeStorage
  profileKey: string
  start: () => void
}) {
  const { copy, t, names, locale } = page
  const [stage] = useState<Stage>(() => {
    try { return storage?.getItem(createGameSlot(storage, profileKey, id).key) ? "saved" : "fresh" } catch { return "fresh" }
  })
  const slides = [
    { key: "cover", label: names[id], picture: <img src={cover(id)} alt="" draggable={false}/> },
    ...shots(id).map((src, at) => ({ key: src, label: copy.picture.replace("{count}", t.number(at + 1)), picture: <img src={src} alt="" draggable={false} decoding="async"/> })),
  ]
  return <Page {...page} title={names[id]} slides={slides} about={t(`arcade.blurb.${id}`)} label={stage === "saved" ? copy.resume : t("arcade.play")} start={start}
    facts={playFacts(page, best, played, stage)} guide={libraryGuide(id, locale, copy)} after={id}/>
}

function stageOf({ spec, progress }: Creation): Stage {
  if (!progress) return "fresh"
  try {
    if (spec.version === 2) {
      const run = restoreGameV2(spec, progress)
      return run.completed === spec.levels.length ? "done" : run.completed || run.moves ? "saved" : "fresh"
    }
    const state = restoreGame(spec, progress)
    return state.status !== "playing" ? "done" : state.moves ? "saved" : "fresh"
  } catch { return "fresh" }
}

/** `busy` while an agent works on a game, `problem` when a new conversation could not be made. */
export function MadePage({ game, origin, busy, problem, start, restart, change, reveal, remove, ...page }: AboutGame & {
  game: Creation
  origin: ArcadeOrigin | undefined
  busy: "busy" | "free"
  problem: string
  start: () => void
  restart: () => void
  change: () => void
  reveal: () => void
  remove: () => void
}) {
  const { copy, t, locale } = page
  const { spec } = game, stage = stageOf(game), words = collectionText(locale), more = gameCopy(locale, text)
  const [confirm, ask] = useState<"" | "asked">("")
  const slides = [
    { key: "cover", label: spec.title, picture: <GameCover game={spec}/> },
    ...game.shot ? [{ key: "shot", label: copy.picture.replace("{count}", t.number(1)), picture: <PlayedBoard game={spec} moves={game.shot}/> }] : [],
  ]
  const [before, after] = copy.madeIn.split("{name}")
  return <Page {...page} title={spec.title} slides={slides} about={spec.version === 2 ? more.campaign : copy.quick.join(" · ")}
    label={stage === "saved" ? copy.resume : stage === "done" ? more.again : t("arcade.play")} start={() => { if (stage === "done") restart(); start() }}
    facts={playFacts(page, game.best, game.played, stage)} guide={useMemo(() => madeGuide(spec, locale, copy), [spec, locale, copy])}>
    <section className={s.text} data-testid="arcade-made-by-you"><h3>{copy.yours}</h3>
      {origin && ("title" in origin ? <p>{before}<Button variant="link" type="button" data-testid="game-page-conversation" onClick={reveal}><bdi>{origin.title}</bdi></Button>{after}</p>
        : <p data-testid="game-page-gone">{copy.gone}</p>)}
      {problem && <p role="alert">{problem}</p>}
      <div className={s.actions}>
        <Button variant="outline" type="button" disabled={busy === "busy"} data-testid="game-page-change" onClick={change}>{copy.changeThis}</Button>
        <Button variant="outline" type="button" data-testid="created-download" onClick={() => savePlayable(spec, t.locale, game.best)}>{words.download}</Button>
        <Button variant="ghost" type="button" disabled={busy === "busy"} data-testid="created-remove" onBlur={() => ask("")}
          onClick={() => { if (confirm) remove(); else ask("asked") }}>{confirm ? words.confirm : words.remove}</Button>
      </div></section>
  </Page>
}

export function DailyPage({ rootKey, storage, start, ...page }: AboutGame & { rootKey: string; storage?: ArcadeStorage; start: () => void }) {
  const { copy, t, locale } = page
  const day = useDay()
  const state = useMemo(() => openDaily(rootKey, storage, day).snapshot(), [rootKey, storage, day])
  const words = dailyText(locale)
  return <Page {...page} title={words.title} start={start} guide={useMemo(() => dailyGuide(state.games, locale, copy), [state, locale, copy])}
    slides={state.games.map(game => ({ key: game.title, label: game.title, picture: <GameCover game={game}/> }))}
    about={state.games.map((game, at) => `${game.title} · ${words.rounds[at]}`).join(", ")}
    label={state.count === 3 ? words.results : state.count || state.resume.some(Boolean) ? words.resume : words.play}
    facts={[[arcadeShell(locale).scores.columns[3], state.total > 0 ? t.number(state.total) : "–"], [copy.progress, `${t.number(state.count)}/${t.number(3)}`], [words.streak, t.number(state.streak)]]}/>
}
