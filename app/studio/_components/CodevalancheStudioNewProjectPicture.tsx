"use client"

import { use, useEffect, useState, type ReactNode } from "react"
import { cover } from "@/components/arcade/catalog.ts"
import { arcadeShell, loadArcadeLocale } from "@/components/arcade/i18n.ts"
import { GameCover } from "@/components/arcade/workshop/GameCover.tsx"
import { SelfPlay } from "@/components/arcade/workshop/SelfPlay.tsx"
import { isCampaign, previewGame, startBrief, type ArcadeGamePattern } from "@/components/arcade/workshop/templates.ts"
import { ArrowUp, Check, Plus } from "@/components/ui/icons"
import { useCodevalancheStudioLocalization, type CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocalization"
import { PAINTED_COLORS } from "@/lib/ui/painted-colors.ts"
import { CodevalancheStudioProjectIconMark } from "./CodevalancheStudioProjectIcon"
import { isNewProjectFormat, isNewProjectPage, isNewProjectTemplate, NEW_PROJECT_FORMATS, NEW_PROJECT_IDEAS, type NewProjectIdea } from "./codevalancheStudioNewProject.ts"
import { EXAMPLE_SITE, NEW_PROJECT_KIND_LOOKS, NEW_PROJECT_TOOL_LOOKS } from "./codevalancheStudioNewProjectLooks.ts"
import type { CodevalancheStudioProjectIcon } from "./codevalancheStudioProjectIcons.ts"
import type { CodevalancheStudioProjectPurpose, CodevalancheStudioProjectTool } from "./codevalancheStudioProjectKind.ts"
import s from "./CodevalancheStudioNewProjectPicture.module.css"

type PictureText = (key: CodevalancheStudioLocaleKey, values?: Record<string, string | number>) => string
const C = PAINTED_COLORS.newProject
/** The example's own colours, from the registry to its style sheet. */
function paint(node: HTMLElement | null) {
  if (node) for (const [name, value] of Object.entries(C)) node.style.setProperty(`--np-${name}`, value)
}
const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches
/** When a part of the picture comes in. */
const after = (ms: number) => ({ "data-after": Math.min(36, Math.round(ms / 100)) })

const games = new Map<ArcadeGamePattern, ReturnType<typeof previewGame>>()
function gameOf(id: ArcadeGamePattern) {
  let game = games.get(id)
  if (!game) games.set(id, game = previewGame(startBrief(id)))
  return game
}
function useArcadeWords() {
  const { translator } = useCodevalancheStudioLocalization()
  use(loadArcadeLocale(translator.locale))
  return arcadeShell(translator.locale).page
}

/** The name of a game template, in Arcade's own words. */
export function NewProjectGameName({ id }: { id: ArcadeGamePattern }) {
  return useArcadeWords().templates[id][0]
}

function useTyped(text: string, wait: number, pace: number) {
  const [typed, setTyped] = useState({ text, count: 0 })
  const count = typed.text === text ? typed.count : 0
  useEffect(() => {
    if (calm()) { setTyped({ text, count: text.length }); return }
    if (count >= text.length) return
    const timer = window.setTimeout(() => setTyped({ text, count: count + 1 }), count ? pace : wait)
    return () => window.clearTimeout(timer)
  }, [text, count, wait, pace])
  return text.slice(0, count)
}

function Peaks({ still = false }: { still?: boolean }) {
  return <svg className={s.peaks} data-still={still || undefined} viewBox={still ? "124 0 232 240" : "0 0 400 240"} preserveAspectRatio="xMidYMax slice" aria-hidden>
    <rect width="400" height="240" fill={C.sky} /><circle className={s.sun} cx="292" cy="96" r="34" fill={C.sun} />
    {([
      ["M0 172 52 128l34 24 58-62 46 48 40-30 62 58 40-34 68 50v110H0Z", C.far],
      ["M0 190l44-34 50 34 52-52 68 60 48-34 60 44 34-22 44 26v90H0Z", C.middle],
      ["M0 214q52-34 112-14t116-6 96 4 76-12v116H0Z", C.near],
      ["M0 240v-20l10-26 10 26 12-34 13 34 9-20 9 20h40l12-32 12 32 10-22 10 22h96l11-30 11 30 13-40 14 40 10-24 10 24h70l12-34 12 34 9-20 8 20v30H0Z", C.trees],
    ] as const).map(([shape, fill], at) => <path key={fill} className={s.layer} {...after(120 + at * 100)} d={shape} fill={fill} />)}
  </svg>
}

const Address = () => <div className={s.address}><i /><i /><i /><span dir="ltr">{EXAMPLE_SITE.host}</span></div>

function Site({ name, t }: { name: string; t: PictureText }) {
  return <div className={s.browser}><Address /><div className={s.site}><Peaks />
    <div className={`${s.nav} ${s.up}`} {...after(560)}><b>{name}</b><span>{t("studio.newProject.sample.site.places")}</span><span>{t("studio.newProject.sample.site.journal")}</span><span>{t("studio.newProject.sample.site.about")}</span></div>
    <div className={s.hero}><h4 className={s.up} {...after(700)}>{name}</h4><p className={s.up} {...after(800)}>{t("studio.newProject.sample.site.line")}</p>
      <i className={s.up} {...after(900)}>{t("studio.newProject.sample.site.start")}</i></div>
  </div></div>
}

const ORDERS = 1284
const BARS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
const CUSTOMERS = ["Harbour Coffee", "Studio Nine", "Paper & Co"]
function WebApp({ name, t }: { name: string; t: PictureText }) {
  const { translator } = useCodevalancheStudioLocalization()
  return <div className={s.browser}><Address /><div className={s.app}>
    <aside><b>{name}</b>{(["overview", "orders", "people"] as const).map((page, at) => <span key={page} data-on={!at || undefined} className={s.up} {...after(200 + at * 70)}>{t(`studio.newProject.sample.app.${page}`)}</span>)}</aside>
    <div><div className={`${s.stat} ${s.up}`} {...after(320)}><small>{t("studio.newProject.sample.app.week")}</small><strong>{ORDERS.toLocaleString(translator.formattingLocale)}</strong></div>
      <div className={s.bars}>{BARS.map((day, at) => <i key={day} data-top={at === BARS.length - 1 || undefined} {...after(480 + at * 70)} />)}</div>
      <div className={s.rows}>{CUSTOMERS.map((customer, at) => <div className={s.up} key={customer} {...after(1000 + at * 110)}><span>{customer}</span><em>{t(at < 2 ? "studio.core.done" : "studio.newProject.sample.app.new")}</em></div>)}</div></div>
  </div></div>
}

const PHOTOS = [["IMG_4821.jpg", "2026-12-24 01.jpg"], ["IMG_4822.jpg", "2026-12-24 02.jpg"], ["IMG_4830.jpg", "2026-12-25 01.jpg"], ["IMG_4837.jpg", "2026-12-26 01.jpg"], ["IMG_4841.jpg", "2026-12-26 02.jpg"], ["IMG_4850.jpg", "2026-12-27 01.jpg"]]
function Script({ name, t }: { name: string; t: PictureText }) {
  const file = name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "") || "project"
  const command = useTyped(`node ${file}.mjs`, 200, 34)
  return <div className={s.terminal} dir="ltr"><p><b>$</b> {command}<i className={s.caret} /></p>
    {PHOTOS.map(([before, now], at) => <p key={before} className={s.up} {...after(900 + at * 170)}><s>{before}</s><span>{now}</span></p>)}
    <div className={`${s.progress} ${s.up}`} {...after(1000)}><i /></div>
    <p className={`${s.up} ${s.good}`} {...after(2350)} dir="auto">{t("studio.newProject.sample.script.done")}</p></div>
}

const CUTS = ["reef", "supernova", "bubbles"] as const
const WAVE = Array.from({ length: 64 }, (_, at) => {
  const half = 11 + Math.abs(Math.sin(at * 1.7) * Math.cos(at * .43)) * 39
  return `M${at * 4 + 2} ${(50 - half).toFixed(1)}v${(half * 2).toFixed(1)}`
}).join("")
function Clip({ name, format }: { name: string; format: keyof typeof NEW_PROJECT_FORMATS }) {
  const { name: app, ratio } = NEW_PROJECT_FORMATS[format]
  return <div className={s.video}><div className={s.screen}><img className={s.blur} src={cover("supernova")} alt="" />
    <div className={s.frame} data-wide={ratio === "16:9" || undefined}>{CUTS.map((id, at) => <img key={id} data-cut={at} src={cover(id)} alt="" />)}
      <p>{name.split(/\s+/u).slice(0, 5).map((word, at) => <b key={`${at}${word}`} {...after(at * 230)}>{word}</b>)}</p></div>
    <span className={s.format} dir="ltr">{app} {ratio}</span></div>
    <div className={s.timeline} dir="ltr"><div className={s.strip}>{CUTS.map(id => <span key={id}>{[0, 1, 2].map(at => <img key={at} src={cover(id)} alt="" />)}</span>)}</div>
      <svg className={s.wave} viewBox="0 0 256 100" preserveAspectRatio="none" aria-hidden><path d={WAVE} stroke={C.video} strokeWidth="2.5" /></svg><u className={s.head} /></div></div>
}

function Game({ id }: { id: ArcadeGamePattern }) {
  const page = useArcadeWords()
  return <SelfPlay game={gameOf(id)} title={page.templates[id][0]} left={page.left} solved={page.solved} />
}

function Paper({ name, idea, t }: { name: string; idea: "plan" | "report" | "guide"; t: PictureText }) {
  const lead = useTyped(t(`studio.newProject.sample.${idea}.lead`), 420, 15)
  return <div className={s.desk}><article className={s.paper}><small className={s.up} {...after(120)}>{t(`studio.newProject.idea.${idea}`)}</small>
    <h4 className={s.up} {...after(200)}>{name}</h4><p>{lead}<i className={s.caret} /></p>
    {idea === "report" ? <><svg className={s.chart} viewBox="0 0 240 92" aria-hidden><path d="M0 91H240M0 61H240M0 31H240" stroke={C.paperLine} />
        <path className={s.fill} d="M0 80C30 74 40 62 70 60s40 6 70-14 60-28 100-38V92H0Z" fill={C.paperAccent} opacity=".14" />
        <path className={s.draw} d="M0 80C30 74 40 62 70 60s40 6 70-14 60-28 100-38" pathLength={1} fill="none" stroke={C.paperAccent} strokeWidth="3" strokeLinecap="round" /></svg>
        <dl>{([["48%", "back"], ["3.2", "pages"], ["12", "sources"]] as const).map(([value, label], at) => <div key={label} className={s.up} {...after(2100 + at * 150)}><dt>{value}</dt><dd>{t(`studio.newProject.sample.report.${label}`)}</dd></div>)}</dl></>
      : idea === "guide" ? <ol>{(["one", "two", "three"] as const).map((step, at) => <li key={step} className={s.up} {...after(1500 + at * 260)}><b>{at + 1}</b><span><strong>{t(`studio.newProject.sample.guide.${step}`)}</strong><small>{t(`studio.newProject.sample.guide.${step}Text`)}</small></span></li>)}</ol>
      : <><h5 className={s.up} {...after(1200)}>{t("studio.newProject.sample.plan.steps")}</h5>
        <ul>{(["one", "two", "three", "four"] as const).map((step, at) => <li key={step} className={s.up} {...after(1300 + at * 200)}><i data-on={at < 2 || undefined} {...after(1700 + at * 320)}>{at < 2 ? <Check aria-hidden /> : null}</i>{t(`studio.newProject.sample.plan.${step}`)}</li>)}</ul>
        <h5 className={s.up} {...after(2300)}>{t("studio.newProject.sample.plan.done")}</h5><p className={s.up} {...after(2380)}>{t("studio.newProject.sample.plan.doneText")}</p></>}
  </article></div>
}

function Blank({ tools, t }: { tools: readonly CodevalancheStudioProjectTool[]; t: PictureText }) {
  const added = tools.filter(tool => tool !== "files")
  return <div className={s.blank}>{added.length ? <div>{added.map(tool => { const { Icon, label } = NEW_PROJECT_TOOL_LOOKS[tool]; return <span key={tool} className={s.pop}><Icon aria-hidden />{t(label)}</span> })}</div>
    : <p>{t("studio.newProject.sample.blank")}</p>}</div>
}

const DID = {
  website: ["landscape", "home", "browser"], webApp: ["data", "overview", "browser"], script: ["folder", "script", "photos"],
  plan: ["page", "first"], report: ["numbers", "chart"], guide: ["steps", "order"], video: ["best", "framed", "title"], game: ["board", "won"],
} as const
function Talk({ idea, t }: { idea: NewProjectIdea | null; t: PictureText }) {
  const format = isNewProjectFormat(idea) ? NEW_PROJECT_FORMATS[idea] : null
  const asked = format ? t("studio.newProject.sample.ask.video", { format: format.name })
    : idea && !isNewProjectFormat(idea) ? t(`studio.newProject.sample.ask.${idea}`) : ""
  const did = format ? DID.video : isNewProjectTemplate(idea) ? DID.game : isNewProjectPage(idea) ? DID[idea] : []
  const text = useTyped(asked, 120, 15)
  return <div className={s.talk}>{asked ? <div className={s.bubble}><span>{asked}</span><em>{text}</em></div> : null}
    {did.map((step, at) => <p key={step} className={s.up} {...after(400 + asked.length * 15 + at * 380)}><Check aria-hidden />{t(`studio.newProject.sample.did.${step}`, format ? { ratio: format.ratio } : undefined)}</p>)}
    <div className={s.composer}><span>{t("studio.newProject.sample.composer")}</span><b><ArrowUp aria-hidden /></b></div></div>
}

function scene(kind: CodevalancheStudioProjectPurpose, idea: NewProjectIdea | null, name: string, tools: readonly CodevalancheStudioProjectTool[], t: PictureText): [ReactNode, CodevalancheStudioProjectTool] {
  const called = name || t("studio.newProject.sample.name")
  if (isNewProjectFormat(idea)) return [<Clip key="clip" name={name || t("studio.newProject.sample.clip.name")} format={idea} />, "video"]
  if (isNewProjectTemplate(idea)) return [<Game key="game" id={idea} />, "game"]
  switch (idea) {
    case "website": return [<Site key="site" name={called} t={t} />, "browser"]
    case "webApp": return [<WebApp key="app" name={called} t={t} />, "browser"]
    case "script": return [<Script key="script" name={name} t={t} />, "terminal"]
    case "plan": case "report": case "guide": return [<Paper key={idea} idea={idea} name={name || t(`studio.newProject.sample.${idea}.name`)} t={t} />, "artifacts"]
    default: return [<Blank key={kind} tools={tools} t={t} />, "files"]
  }
}

/**
 * A small Codevalanche window that shows the project before it exists. Everything in
 * it is drawn here from fixed examples: no agent, no network. To a screen reader
 * it is one picture. The animations rest while the window is not on screen.
 */
export default function CodevalancheStudioNewProjectPicture({ kind, idea, name, icon, tools }: {
  kind: CodevalancheStudioProjectPurpose
  idea: NewProjectIdea | null
  name: string
  icon: CodevalancheStudioProjectIcon | null
  tools: readonly CodevalancheStudioProjectTool[]
}) {
  const { t } = useCodevalancheStudioLocalization()
  const [resting, setResting] = useState<"yes" | "no">("no")
  useEffect(() => {
    const read = () => setResting(document.hidden ? "yes" : "no")
    document.addEventListener("visibilitychange", read)
    return () => document.removeEventListener("visibilitychange", read)
  }, [])
  const shown = idea ?? NEW_PROJECT_IDEAS[kind][0] ?? null
  const look = NEW_PROJECT_KIND_LOOKS[kind]
  const [pane, active] = scene(kind, shown, name, tools, t)
  const label = isNewProjectFormat(shown) ? NEW_PROJECT_FORMATS[shown].name : isNewProjectPage(shown) ? t(`studio.newProject.idea.${shown}`) : null
  return <div className={s.stage} ref={paint} data-resting={resting === "yes" || undefined} data-testid="new-project-picture" data-kind={kind} data-idea={shown ?? undefined}
    role="img" aria-label={label ? t("studio.newProject.exampleOf", { kind: t(look.label), idea: label }) : t("studio.newProject.example", { kind: t(look.label) })}>
    <div className={s.window} ref={paint} data-new-project-window="" aria-hidden="true">
      <div className={s.tab}><span>{name || icon ? <CodevalancheStudioProjectIconMark icon={icon} fallbackName={name} size={18} /> : <look.Icon aria-hidden />}<b>{name || t("studio.hub.new.title")}</b></span><Plus aria-hidden /></div>
      <div className={s.body}><Talk key={`talk-${shown ?? kind}`} idea={shown} t={t} /><div className={s.pane} key={`pane-${kind}`}>{pane}</div>
        <div className={s.rail} key={`rail-${kind}`}>{tools.map((tool, at) => { const { Icon } = NEW_PROJECT_TOOL_LOOKS[tool]; return <span key={tool} data-on={tool === active || undefined} className={s.pop} {...after(120 + at * 70)}><Icon aria-hidden /></span> })}</div></div>
    </div>
    <p className={s.caption} aria-hidden="true"><span>{t("studio.newProject.opensWith")}</span>{tools.map(tool => <b key={tool}>{t(NEW_PROJECT_TOOL_LOOKS[tool].label)}</b>)}</p>
  </div>
}

const FORMAT_COVERS = { tiktok: "reef", reels: "bubbles", shorts: "supernova", youtube: "express" } as const
function Page({ back, children }: { back: string; children: ReactNode }) {
  return <svg viewBox="-3 -9 106 113" preserveAspectRatio="xMidYMid slice" aria-hidden><rect x="-60" y="-60" width="220" height="220" fill={back} />{children}</svg>
}

/** The picture on a place to start from. */
export function NewProjectIdeaArt({ idea }: { idea: NewProjectIdea }) {
  if (isNewProjectTemplate(idea)) return <GameCover game={gameOf(idea)} />
  if (isNewProjectFormat(idea)) {
    const { ratio } = NEW_PROJECT_FORMATS[idea]
    return <span className={s.ratio} data-wide={ratio === "16:9" || undefined}><img src={cover(FORMAT_COVERS[idea])} alt="" /><i dir="ltr">{ratio}</i></span>
  }
  if (idea === "website") return <Peaks still />
  if (idea === "webApp") return <Page back={C.appPaper}><rect x="-60" y="-60" width="82" height="220" fill={C.appSide} /><path d="M7 16h8M7 27h6M7 38h8" stroke={C.appSideInk} strokeWidth="3.5" strokeLinecap="round" /><path d="M32 17h22" stroke={C.appInk} strokeWidth="6" strokeLinecap="round" />
    {[20, 31, 26, 42, 54].map((height, at) => <rect key={height} x={29 + at * 12.5} y={84 - height} width="9" height={height} rx="2" fill={at === 4 ? C.appTop : C.appBar} />)}</Page>
  if (idea === "script") return <Page back={C.terminal}><path d="m18 22 12 11-12 11M41 44h20" fill="none" stroke={C.terminalOk} strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round" /><path d="M18 60h58M18 71h38" stroke={C.terminalDim} strokeWidth="4.5" strokeLinecap="round" /></Page>
  return <Page back={idea === "plan" ? C.planDesk : idea === "report" ? C.reportDesk : C.guideDesk}><g transform="translate(-10 0)"><path d="M26 14h68v140H26Z" fill={C.paper} /><path d="M35 26h34" stroke={C.paperInk} strokeWidth="5" strokeLinecap="round" />
    {idea === "report" ? <path d="m35 70 14-13 11 6 12-18 14-7" fill="none" stroke={C.reportInk} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
      : [40, 55, 70].map((y, at) => <g key={y}>{idea === "plan" ? <rect x="34" y={y - 4.5} width="9" height="9" rx="2.5" fill={at < 2 ? C.paperAccent : "none"} stroke={C.paperAccent} strokeWidth="1.5" /> : <circle cx="39" cy={y} r="5.5" fill={C.guideInk} />}
        <path d={`M50 ${y}h${[34, 26, 31][at]}`} stroke={C.paperFaint} strokeWidth="4" strokeLinecap="round" /></g>)}</g></Page>
}

/** The small window grows into the real one, over a project that is already opening. */
export function growNewProjectPicture() {
  const from = document.querySelector<HTMLElement>("[data-new-project-window]")
  if (!from || calm()) return
  const box = from.getBoundingClientRect()
  if (!box.width || !box.height) return
  const copy = from.cloneNode(true) as HTMLElement
  copy.removeAttribute("data-new-project-window")
  copy.inert = true
  copy.classList.add(s.leaving)
  Object.assign(copy.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` })
  document.body.append(copy)
  const end = `translate(${-box.left}px,${-box.top}px) scale(${innerWidth / box.width},${innerHeight / box.height})`
  copy.animate([{ transform: "none", opacity: 1 }, { opacity: 1, offset: .45 }, { transform: end, opacity: 0 }], { duration: 420, easing: "cubic-bezier(.3,.7,.2,1)" })
    .finished.catch(() => undefined).finally(() => copy.remove())
}
