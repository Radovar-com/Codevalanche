"use client"

import { lazy, Suspense, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import type { ArcadeTranslator } from "../i18n.ts"
import { Arrived } from "../Arrived"
import { Icon } from "../Icon"
import { atelierCopy, ideaLimit } from "./atelierCopy.ts"
import { BoardEditor } from "./BoardEditor"
import type { Creation, useCreations } from "./collection"
import { GameCover } from "./GameCover"
import type { PlayerProps } from "./Player"
import type { ArcadePageCopy } from "./templates.ts"
import p from "../Page.module.css"

const Player = lazy(() => import("./Player"))

/** Beside the conversation: the game being made or changed there. */
export function GamePane({ library, copy, t, locale, name, step, games, open, meanwhile, sound, children }: {
  library: ReturnType<typeof useCreations>
  copy: ArcadePageCopy
  t: ArcadeTranslator
  locale: string
  /** What the person called the game that is being made. */
  name: string
  /** How far the game being made has come, or undefined when none is. */
  step: 0 | 1 | 2 | undefined
  /** The games made in this project. */
  games: readonly Creation[]
  open: (game: Creation) => void
  meanwhile: () => void
  sound: PlayerProps["onSound"]
  children: ReactNode
}) {
  const game = library.editing
  if (step !== undefined && !game) return <div className={p.wait} data-testid="arcade-making" role="status">
    <span className={p.spinner} aria-hidden="true"/>
    <b>{name ? copy.agentMaking.replace("{name}", name) : copy.sending}</b>
    <ol>{copy.steps.map((text, at) => <li key={text} data-on={at <= step} aria-current={at === step ? "step" : undefined}>{text}</li>)}</ol>
    <p className={p.note}>{copy.leave}</p>
    <div className={p.row}><Button variant="outline" size="sm" type="button" data-testid="arcade-meanwhile" onClick={meanwhile}>{copy.meanwhile}</Button>
      {library.job && <Button variant="ghost" size="sm" type="button" data-testid="arcade-cancel-build" onClick={library.cancel}>{atelierCopy(t.locale).back}</Button>}</div>
  </div>
  if (!game) return <>
    {games.length > 0 && <section className={p.section}><h3>{copy.inProject}</h3>
      <div className={p.list}>{games.map(item => <Button variant="native" size="unstyled" type="button" key={item.id} onClick={() => library.edit(item)}>
        <span><GameCover game={item.spec}/></span><b><bdi>{item.spec.title}</bdi></b><small>{item.best > 0 && copy.best.replace("{score}", t.number(item.best))}</small>
      </Button>)}</div></section>}
    {children}
  </>
  return <Bench key={game.id} {...{ library, copy, t, locale, game, open, sound, busy: step !== undefined }}/>
}

function Bench({ library, copy, t, locale, game, open, sound, busy }: Pick<Parameters<typeof GamePane>[0], "library" | "copy" | "t" | "locale" | "open" | "sound"> & {
  game: Creation; busy: boolean
}) {
  const [face, setFace] = useState<"board" | "play">("board")
  const look = useRef<HTMLDivElement>(null)
  const [turned, setTurned] = useState<"as-made" | "turned">("as-made")
  const [idea, setIdea] = useState("")
  const [sent, setSent] = useState<Creation>()
  // The words stay until the changed game is here, and through every refusal.
  const words = sent && sent.spec !== game.spec && idea === "" ? "" : idea
  function send() {
    if (busy || !idea.trim()) return
    if (library.build(idea)) setSent(game)
  }
  if (sent && sent.spec !== game.spec) { setSent(undefined); setIdea(""); setFace("board") }
  return <div className={p.section} data-testid="arcade-workshop">
    <Button variant="ghost" size="sm" type="button" className={p.back} disabled={busy} data-testid="arcade-cancel-edit" onClick={() => library.edit()}><Icon name="back"/>{copy.inProject}</Button>
    <div className={p.row}><h3><bdi>{game.spec.title}</bdi></h3>
      <Button variant="outline" size="sm" type="button" data-testid="arcade-see-in-arcade" onClick={() => open(game)}>{copy.open}</Button></div>
    <div className={p.bench}>
      <div className={p.look} ref={look}>
        {face === "play" ? <Suspense fallback={<p role="status">{t("arcade.loading")}</p>}><Player embedded game={game.spec} locale={locale} onSound={sound}
          onFinish={(score, won) => { if (won) library.update(game.id, { best: score }) }}/>
          <Arrived tell={() => {
            // Play was pressed here. Someone who writes elsewhere by now keeps the keys.
            if (look.current?.contains(document.activeElement)) look.current.querySelector<HTMLElement>("[data-testid=workshop-player]")?.focus({ preventScroll: true })
          }}/></Suspense>
          : <BoardEditor game={game} locale={locale} translate={t} onCopy={library.copyBoard} disabled={busy} change={next => setTurned(next ? "turned" : "as-made")}/>}
        <Button variant={face === "play" ? "outline" : "default"} type="button" disabled={busy || turned === "turned"} data-testid="workshop-test-game"
          onClick={() => setFace(face === "play" ? "board" : "play")}>{face === "play" ? copy.board : <><Icon name="play"/>{t("arcade.play")}</>}</Button>
      </div>
      <form className={p.form} onSubmit={event => { event.preventDefault(); send() }}>
        <label className={p.field}><span>{copy.askChange}</span>
          <Textarea dir="auto" rows={3} maxLength={ideaLimit} value={words} placeholder={copy.changeHint} readOnly={busy} data-testid="arcade-idea"
            aria-keyshortcuts="Control+Enter Meta+Enter"
            onKeyDown={event => {
              if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.nativeEvent.isComposing) return
              event.preventDefault()
              if (!event.repeat) send()
            }}
            onChange={event => setIdea(event.currentTarget.value)}/></label>
        <Button type="submit" className={p.back} aria-busy={busy} disabled={busy || !library.available || !idea.trim()} data-testid="arcade-build">{busy ? copy.sending : copy.send}</Button>
        <div className={p.ideas}>{copy.ideas.map(text => <Button variant="outline" size="xs" type="button" key={text} disabled={busy} onClick={() => setIdea(text)}>{text}</Button>)}</div>
        {library.error && <div role="alert" className={p.problem} data-testid="arcade-build-error">{library.error}
          {library.repair && library.available && <Button variant="outline" size="sm" type="button" data-testid="arcade-repair" onClick={library.repair}>{atelierCopy(t.locale).repair}</Button>}</div>}
      </form>
    </div>
  </div>
}
