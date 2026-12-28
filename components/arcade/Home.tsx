import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import type { ArcadeTitleId } from "./api.ts"
import { cover, order } from "./catalog"
import type { ArcadeTranslator } from "./i18n.ts"
import { Icon } from "./Icon"
import { collectionText } from "./workshop/collectionText"
import type { Creation, useCreations } from "./workshop/collection"
import { GameCover } from "./workshop/GameCover"
import type { ArcadePageCopy } from "./workshop/templates.ts"
import s from "./Arcade.module.css"
import p from "./Page.module.css"

export type ArcadeShelf = "all" | "mine" | "favorites" | "scores" | "packs"

export function matchesTitle(title: string, query: string) {
  const clean = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  return clean(title).includes(clean(query.trim()))
}

type MineProps = {
  library: ReturnType<typeof useCreations>
  items: readonly Creation[]
  copy: ArcadePageCopy
  t: ArcadeTranslator
  open: (game: Creation) => void
  edit: (game: Creation) => void
  openJob: () => void
}

function Mine({ library, items, copy, t, open, edit, openJob, making }: MineProps & { making: boolean }) {
  const text = collectionText(t.locale)
  const busy = !!library.job
  return <section className={p.section} data-testid="arcade-created">
    <h3>{copy.mine}</h3>
    {library.temporary && items.length > 0 && <p role="status" className={p.note}>{text.temporary}</p>}
    <div className={s.gallery}>
      {making && <article>
        <Button variant="native" size="unstyled" type="button" className={p.building} data-testid="arcade-building" onClick={openJob}>
          <span className={p.spinner} aria-hidden="true"/><small>{copy.making}</small>
        </Button>
      </article>}
      {items.map(game => <article className={s.tile} key={game.id} data-creation={game.id}>
        <Button variant="native" size="unstyled" type="button" data-testid="created-play" onClick={() => open(game)}>
          <span className={s.poster}><GameCover game={game.spec}/></span>
          <span className={s.tileName}><b><bdi>{game.spec.title}</bdi></b></span>
          <p>{game.best > 0 ? copy.best.replace("{score}", t.number(game.best)) : copy.unfinished}</p>
        </Button>
        <span className={p.links}>
          <Button variant="link" size="xs" type="button" disabled={busy} data-testid="created-edit" onClick={() => edit(game)}>{copy.change}</Button>
        </span>
      </article>)}
    </div>
  </section>
}

export function Home({ mine, daily, names, game, started, best, favorites, like, open, play, classics, shelf, query }: {
  mine: MineProps
  daily: ReactNode
  names: Record<ArcadeTitleId, string>
  game: ArcadeTitleId
  started: boolean
  best: (id: ArcadeTitleId) => number
  favorites: readonly ArcadeTitleId[]
  like: (id: ArcadeTitleId) => void
  /** Every card opens the page of its game. Only the button in the large card starts one. */
  open: (id: ArcadeTitleId, hero?: boolean) => void
  play: (id: ArcadeTitleId) => void
  classics?: () => void
  shelf: "all" | "mine" | "favorites"
  query: string
}) {
  const { copy, t } = mine
  const grid = useRef<HTMLDivElement>(null)
  const refocus = useRef<string | undefined>(undefined)
  const loved = shelf === "favorites"
  const searching = !!query.trim()
  const list = order.filter(id => (!loved || favorites.includes(id)) && matchesTitle(names[id], query))
  useLayoutEffect(() => {
    // The card a person takes out of their favourites leaves the list: the focus goes to the next heart.
    const id = refocus.current
    refocus.current = undefined
    if (id !== undefined) grid.current?.querySelector<HTMLButtonElement>(`[data-heart="${id}"]`)?.focus()
  }, [favorites])
  const making = !searching && !!mine.library.job && !mine.library.job.gameId
  // Nothing made yet is not a section: the one button that makes a game is above.
  const mineRow = (making || mine.items.length > 0) && <Mine {...mine} making={making}/>
  const gallery = <section className={p.section}>
    <div className={p.row}><h3 aria-live="polite">{t(loved ? "arcade.library.favorites" : "arcade.library.all")} <span>{t.number(list.length)}</span></h3>
      {classics && !loved && !searching && <Button variant="ghost" size="sm" type="button" data-testid="arcade-classics" onClick={classics}><Icon name="game"/>{t("arcade.library.classics")}</Button>}</div>
    {list.length ? <div className={s.gallery} ref={grid}>
      {list.map((id, at) => <article key={id} className={s.tile}>
        <Button variant="native" size="unstyled" type="button" data-game={id} onClick={() => open(id)}>
          <span className={s.poster}><img src={cover(id)} alt="" loading="lazy"/></span>
          <span className={s.tileName}><b>{names[id]}</b></span>
          <p>{best(id) > 0 && copy.best.replace("{score}", t.number(best(id))) + " · "}{t(`arcade.blurb.${id}`)}</p>
        </Button>
        <Button variant="native" size="unstyled" type="button" className={s.fav} data-heart={id} onClick={() => {
          if (loved) refocus.current = list[at + 1] ?? list[at - 1]
          like(id)
        }} aria-pressed={favorites.includes(id)} aria-label={t("arcade.library.favorite") + " · " + names[id]}><Icon name="heart" fill={favorites.includes(id)}/></Button>
      </article>)}
    </div> : <p role="status" className={p.note}>{searching ? copy.none : t("arcade.library.empty")}</p>}
  </section>
  if (shelf === "mine") return mineRow || <p role="status" className={p.note}>{searching ? copy.none : copy.createIntro}</p>
  if (loved) return gallery
  if (searching) return <Fragment>{mineRow}{(list.length > 0 || !mine.items.length) && gallery}</Fragment>
  return <>
    <div className={s.spotlight}>
      <div className={s.hero}>
        <img src={cover(game)} alt=""/>
        <div>
          <span><Icon name="game"/>{started ? t("arcade.library.last") : t("arcade.library.pick")}</span>
          <h2><Button variant="native" size="unstyled" type="button" className={p.name} data-testid="arcade-hero-page" onClick={() => open(game, true)}>{names[game]}</Button></h2><p>{t(`arcade.blurb.${game}`)}</p>
          <Button type="button" data-testid="arcade-play" onClick={() => play(game)}><Icon name="play"/>{started ? copy.resume : t("arcade.play")}</Button>
        </div>
      </div>
      {daily}
    </div>
    {mineRow}
    {gallery}
  </>
}
