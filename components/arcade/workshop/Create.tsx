"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { ChipGroup } from "@/components/ui/chip-group"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import type { ArcadePlaces } from "../page"
import { Icon } from "../Icon"
import { GameCover } from "./GameCover"
import { SelfPlay } from "./SelfPlay"
import { briefText, extraLimit, heroes, isCampaign, ownLimit, previewGame, readIdea, startBrief, templateIds, worlds,
  type ArcadeBrief, type ArcadePageCopy, type ArcadeGamePattern } from "./templates.ts"
import p from "../Page.module.css"

type CreateProps = {
  copy: ArcadePageCopy
  locale: string
  brief: ArcadeBrief | undefined
  change: (brief: ArcadeBrief | undefined) => void
  places: ArcadePlaces | undefined
  /** The conversation this page sits beside, offered first. */
  here?: string
  sending: boolean
  problem?: string
  send: (place: string) => void
}

function Card({ id, copy, pick }: { id: ArcadeGamePattern; copy: ArcadePageCopy; pick: () => void }) {
  const [look, setLook] = useState<"still" | "playing">("still")
  const game = useMemo(() => previewGame(startBrief(id)), [id])
  const [name, text] = copy.templates[id]
  return <Button variant="native" size="unstyled" type="button" className={p.card} data-template={id} onClick={pick}
    onPointerEnter={event => { if (event.pointerType === "mouse") setLook("playing") }} onPointerLeave={() => setLook("still")}
    onFocus={() => setLook("playing")} onBlur={() => setLook("still")}>
    <span className={p.cover}>{look === "playing" ? <SelfPlay game={game}/> : <GameCover game={game}/>}</span>
    <span className={p.words}><b>{name}</b><small>{text}</small></span>
  </Button>
}

/** The question comes first. Nothing leaves before the last button, and the page says where it goes. */
export function Create(props: CreateProps) {
  const { copy, brief, change } = props
  if (brief) return <Details {...props} brief={brief}/>
  return <div className={p.pick} data-testid="arcade-create">
    <h3>{copy.ask}</h3>
    {([[copy.quick, templateIds.filter(id => !isCampaign(id))], [copy.campaign, templateIds.filter(isCampaign)]] as const).map(([[name, text], ids]) =>
      <section key={name}><h4>{name} <span>{text}</span></h4>
        <div className={p.cards}>{ids.map(id => <Card key={id} id={id} copy={copy} pick={() => change(startBrief(id))}/>)}</div>
      </section>)}
    <Button variant="native" size="unstyled" type="button" className={p.own} data-template="own" onClick={() => change(startBrief("stars", true))}>
      <Icon name="create"/><span className={p.words}><b>{copy.own}</b><small>{copy.ownText}</small></span>
    </Button>
  </div>
}

function Details({ copy, locale, brief, change, places, here, sending, problem, send }: CreateProps & { brief: ArcadeBrief }) {
  const [list] = useState(() => places?.list() ?? [])
  const [chosen, choose] = useState<string>()
  const place = list.find(item => item.id === (chosen ?? here)) ?? list[0]
  const [fresh, setFresh] = useState<"unknown" | "subscription">("unknown")
  useEffect(() => {
    let current = true
    places?.newOnSubscription().then(yes => { if (current) setFresh(yes ? "subscription" : "unknown") }, () => {})
    return () => { current = false }
  }, [places])
  const subscription = place?.agent?.subscription ?? (place?.conversation === undefined && fresh === "subscription")
  const [letter, setLetter] = useState<"closed" | "open">("closed")
  const top = useRef<HTMLHeadingElement>(null)
  const { own, template, theme, avatar, difficulty, variant } = brief
  const [name, text] = copy.templates[template]
  const game = useMemo(() => previewGame({ own, template, theme, avatar, difficulty, variant, title: "", idea: "" }),
    [own, template, theme, avatar, difficulty, variant])
  const up = (part: Partial<ArcadeBrief>) => change({ ...brief, ...part })
  useEffect(() => { top.current?.focus({ preventScroll: true }); top.current?.scrollIntoView({ block: "nearest" }) }, [])
  const label = (item: typeof list[number]) => item.conversation === undefined
    ? copy.newIn.replace("{name}", item.project || copy.myGames) : `${item.project}: ${item.conversation}`
  const letterText = briefText(brief, copy)
  return <div className={p.pick} data-testid="arcade-create-details">
    <Button variant="ghost" size="sm" type="button" className={p.back} data-testid="arcade-create-back" disabled={sending} onClick={() => change(undefined)}><Icon name="back"/>{copy.other}</Button>
    <div className={p.two}>
      <div className={p.look}>
        <div className={p.stage}><SelfPlay game={game} title={own ? copy.ownTitle : name} left={copy.left} solved={copy.solved}/></div>
        <p className={p.note}>{copy.plays}</p>
        <Button variant="link" size="xs" type="button" data-testid="arcade-other-board" onClick={() => up({ variant: variant + 1 })}>{copy.another}</Button>
      </div>
      <form className={p.form} onSubmit={event => { event.preventDefault(); if (place) send(place.id) }}>
        <h3 ref={top} tabIndex={-1}>{own ? copy.ownTitle : name}</h3>
        {own ? <label className={p.field}><span>{copy.ownAsk}</span>
          <Textarea dir="auto" rows={3} maxLength={ownLimit} value={brief.idea} placeholder={copy.ownHint} readOnly={sending} data-testid="arcade-idea"
            onChange={event => { const idea = event.currentTarget.value; up({ idea, ...readIdea(idea, copy, locale) }) }}/>
          <small>{brief.idea.trim() ? `${copy.closest.replace("{name}", name)}. ${text}` : copy.follows}</small></label> : <p className={p.note}>{text}</p>}
        <label className={p.field}><span>{copy.name}</span>
          <Input dir="auto" value={brief.title} maxLength={52} placeholder={own ? copy.myGame : name} readOnly={sending} data-testid="arcade-game-name" onChange={event => up({ title: event.currentTarget.value })}/></label>
        <div className={p.field}><span>{copy.world}</span><ChipGroup ariaLabel={copy.world} value={theme} onValueChange={next => up({ theme: next })}
          options={worlds.map(value => ({ value, label: copy.worlds[value] }))}/></div>
        <div className={p.field}><span>{copy.hero}</span><ChipGroup ariaLabel={copy.hero} value={avatar} onValueChange={next => up({ avatar: next })}
          options={heroes.map(value => ({ value, label: copy.heroes[value] }))}/></div>
        <div className={p.field}><span>{copy.difficulty}</span><ChipGroup ariaLabel={copy.difficulty} value={copy.levels[difficulty - 1]}
          onValueChange={next => up({ difficulty: next === copy.levels[0] ? 1 : next === copy.levels[1] ? 2 : 3 })}
          options={copy.levels.map(value => ({ value, label: value }))}/></div>
        {!own && <label className={p.field}><span>{copy.extra}</span>
          <Textarea dir="auto" rows={2} maxLength={extraLimit} value={brief.idea} placeholder={copy.extraHint} readOnly={sending} onChange={event => up({ idea: event.currentTarget.value })}/></label>}
        <div className={p.where}>
          <div className={p.field}><span>{copy.where}</span>
            {place && <Select value={place.id} disabled={sending} onValueChange={choose}>
              <SelectTrigger className="w-full" aria-label={copy.where} data-testid="arcade-place"><SelectValue/></SelectTrigger>
              <SelectContent data-arcade-list="">{list.map(item => <SelectItem key={item.id} value={item.id}>{label(item)}</SelectItem>)}</SelectContent>
            </Select>}
          </div>
          <p>{place?.agent ? copy.sendsTo.replace("{name}", place.agent.name) : copy.sends}{subscription && " " + copy.subscription}</p>
          <Button variant="link" size="xs" type="button" className={p.back} aria-expanded={letter === "open"} data-testid="arcade-see-message"
            onClick={() => setLetter(letter === "open" ? "closed" : "open")}>{letter === "open" ? copy.hide : copy.message}</Button>
          {letter === "open" && <blockquote dir="auto">{letterText}</blockquote>}
        </div>
        {problem && <p role="alert" className={p.problem}>{problem}</p>}
        <Button type="submit" className={p.back} data-testid="arcade-send" aria-busy={sending} disabled={sending || !place || own && !brief.idea.trim()}>{sending ? copy.sending : copy.send}</Button>
      </form>
    </div>
  </div>
}
