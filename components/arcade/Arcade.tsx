"use client"

import { Checkbox } from "@/components/ui/checkbox"
import { Range } from "@/components/ui/range"
import { Button } from "@/components/ui/button"
import type { ArcadePoint } from "./point.ts"
import { ARCADE_NAME, NINJA_NAME } from "../../lib/localization/arcade/names.ts"
import "./art-palette.css"
import { Component, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type KeyboardEvent, type PointerEvent, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { type ArcadeStage, type ArcadeTitleId } from "./api.ts"
import type { ArcadeLadder } from "./rank.ts"
import { createArcadeTranslator, type ArcadeTranslator } from "./i18n.ts"
import { games, order } from "./catalog"
import { useArcadeScores } from "./scores/useArcadeScores.ts"
import { createGameSlot, keep, profileRoot, type ArcadeStorage } from "./storage.ts"
import type { Keeping } from "./saves.ts"
import { useArcadeAudio } from "./sound"
import { orbitPack } from "./packs"
import { Arrived } from "./Arrived"
import { Icon, type ArcadeGlyph } from "./Icon"

import Daily, { DailyCard, dailyTitle } from "./daily"
import { loadArcadeLocale, arcadeShell, type StudioLookup } from "./i18n.ts"
import { openArcadeStorage, type ArcadeStorageAdapter } from "../../lib/arcade-storage/indexedDb.ts"
import { loadGameLocale, gameCopy } from "./gameLocale.ts"
import { textDirection } from "../../lib/localization/arcade/language.ts"

import { ChipGroup } from "@/components/ui/chip-group"
import { SearchField } from "@/components/ui/search-field"
import { Home, matchesTitle, type ArcadeShelf } from "./Home"
import { DailyPage, LibraryPage, MadePage, type ArcadeItem } from "./GamePage"
import { ArcadeModal, ArcadeWindow, useArcadePage, type ArcadePage, type ArcadePlaces } from "./page"
import { Packs } from "./packs/Packs"
import { maxGames, useCreations, type Creation, type BuildPort } from "./workshop/collection"
import { collectionText } from "./workshop/collectionText"
import { briefText, briefTitle, isCampaign, keepUnsentBrief, readUnsentBrief, startBrief, type ArcadeGamePattern } from "./workshop/templates.ts"
import { useWorkshopTarget, type WorkshopDock } from "./workshop/useWorkshopTarget.ts"
import s from "./Arcade.module.css"
import p from "./Page.module.css"

const ArcadeScores=lazy(()=>import("./scores").then(m=>({default:m.ArcadeScores})))
const Player=lazy(()=>import("./workshop/Player"))
const Create=lazy(()=>import("./workshop/Create").then(m=>({default:m.Create})))
const GamePane=lazy(()=>import("./workshop/GamePane").then(m=>({default:m.GamePane})))

/** What the person pressed to get here. */
export type ArcadeAction = {
  short?: boolean
  message?: {agentConversationId:string;generatedRequestId:string;generatedLevel:string;edit?:boolean}
  workshop?: {conversation:string;template?:ArcadeGamePattern|"own"}
}
type ArcadeProps = BuildPort & {
  /** The page of the host that Arcade fills. Without one it covers the window. */
  page?: ArcadePage
  /** Where an agent can make a game. */
  places?: ArcadePlaces
  /** The chat on screen can take a message now. */
  agentReady?: boolean
  workshopDock?: WorkshopDock | null
  action?: ArcadeAction
  composerInset?: number
  agentReason?: string
  profileKey: string
  /** Supply a stable, preloaded store for the life of this profile. */
  storage?: ArcadeStorage
  locale: string
  studio?:{translate:StudioLookup;format:string}
  translate?: ArcadeTranslator
  legacy?: ComponentType<{paused:boolean;onWin?:()=>void}>
  libraryRequest?: number
  companion?: ArcadeStage["companion"] & { renderMood?: (mood:"idle"|"thinking"|"happy")=>ReactNode }
  agentState?: "idle"|"working"|"needs_attention"|"finished"
  agentEventId?: string
  agentQuestion?: boolean
  onFocusAgent?: ()=>void
  ladder?: ArcadeLadder
  orbitUrl?: string
  onClose: ()=>void
}
const breakText = {
  done: "break.done",
} as const
/** How long a conversation may take to open before the person is told that nothing was sent. */
const SEND_WAIT = 30_000

class GameBoundary extends Component<{fallback: ReactNode; children:ReactNode;failed?:()=>void},{failed:boolean}> {
  override state={failed:false}
  override componentDidCatch(){this.props.failed?.()}
  static getDerivedStateFromError(){return {failed:true}}
  override render(){return this.state.failed?this.props.fallback:this.props.children}
}

function stored(key:string,storage?:ArcadeStorage) {
  const fresh={last:"bloomfall" as ArcadeTitleId,started:false,fav:[] as ArcadeTitleId[],played:{} as Partial<Record<ArcadeTitleId,number>>}
  try {
    const data=JSON.parse(storage?.getItem(key) || "null")
    if(data && order.includes(data.last)) {
      return {last:data.last as ArcadeTitleId, started:!!data.started,
        fav:order.filter(id=>Array.isArray(data.fav)&&data.fav.includes(id)),
        played:Object.fromEntries(order.flatMap(id=>Number.isSafeInteger(data.played?.[id])&&data.played[id]>0?[[id,data.played[id]]]:[])) as typeof fresh.played}
    }
    return fresh
  } catch { return fresh }
}

function BasePet() {
  return <svg viewBox="0 0 80 80" width="100%" height="100%" aria-hidden>
    <path d="M12 36 7 11 28 19Q42 14 53 19L74 10 69 36Q77 68 40 71Q2 68 12 36Z" fill="var(--arc-art-teal-22)" stroke="var(--arc-art-sky-13)" strokeWidth="4"/>
    <path d="M17 41Q17 28 40 28T63 42Q63 59 40 59T17 41" fill="var(--arc-art-blue-16)"/>
    <path d="M28 39v9m24-9v9" stroke="var(--arc-art-yellow-91)" strokeWidth="6" strokeLinecap="round"/>
    <path d="m40 9 3 6 6 2-6 3-3 6-3-6-6-3 6-2Z" fill="var(--arc-art-yellow-22)"/>
  </svg>
}
function clamp(box:HTMLElement,p:ArcadePoint):ArcadePoint {
  return {x:Math.max(4,Math.min(p.x,window.innerWidth-box.offsetWidth-5)),y:Math.max(4,Math.min(p.y,window.innerHeight-box.offsetHeight-5))}
}
export default function Arcade(props:ArcadeProps) {
  return <Profile {...props} key={props.profileKey}/>
}

function Profile(props:ArcadeProps) {
  const {profileKey,locale,storage:provided}=props
  const [language,setLanguage]=useState("")
  const [keeping,setKeeping]=useState<Keeping>("kept")
  const [disk,setDisk]=useState<{storage?:ArcadeStorage}>()
  const [loadError,setLoadError]=useState<Error>()
  useEffect(()=>{
    let current=true
    Promise.all([loadArcadeLocale(locale),loadGameLocale(locale)]).then(()=>{
      if(current)setLanguage(locale)
    }).catch(error=>{if(current)setLoadError(error)})
    return ()=>{current=false}
  },[locale])
  useEffect(()=>{
    if(provided)return
    let current=true
    let adapter:ArcadeStorageAdapter|undefined
    const warn=()=>{if(current)setKeeping("session")}
    void openArcadeStorage(profileKey,warn).then(db=>{
      if(!current){db.close();return}
      adapter=db
      setDisk({storage:db})
    },()=>{if(current){warn();setDisk({})}})
    const save=()=>{void adapter?.flush().catch(warn)}
    window.addEventListener("pagehide",save)
    return ()=>{current=false;window.removeEventListener("pagehide",save);adapter?.close()}
  },[profileKey,provided])
  if(loadError)throw loadError
  if(!language||!provided&&!disk)return null
  return <Instance {...props} locale={language} storage={provided??disk?.storage} keeping={keeping}/>

}
function Instance({keeping,workshopDock,studio,action,composerInset=0,profileKey,storage,locale,translate,legacy:Legacy,libraryRequest=0,companion,agentState="idle",agentEventId,agentQuestion,agentReady,onFocusAgent,ladder,onClose,orbitUrl,agentReason,page:host,places,...buildPort}:ArcadeProps & {keeping:Keeping}) {
  const t=useMemo(()=>translate??createArcadeTranslator(locale,studio?.translate,studio?.format),[translate,locale,studio?.translate,studio?.format])
  const rootKey=profileRoot(profileKey)
  const [prefs,setPrefs]=useState(()=>stored(rootKey,storage))
  const game=prefs.last
  const copy=arcadeShell(locale).page
  const page=useArcadePage(host,libraryRequest)
  const {Frame}=page
  const [selected,setSelected]=useState<string>()
  const [mode,setMode]=useState<"game"|"daily"|"classic">("game")
  const daily=mode==="daily",classic=mode==="classic"
  // A game is played on the page, or in the corner of the window while the person works.
  const [place,setPlace]=useState<"closed"|"page"|"corner">("closed")
  const open=place!=="closed",corner=place==="corner"
  const [view,setView]=useState<"home"|"create"|"item">("home")
  // The game whose page is open. A game that runs belongs to its page: going back from it leads there.
  const [item,setItem]=useState<ArcadeItem>()
  const [saving,setSaving]=useState<Keeping>("kept")
  // Only for this visit. Never write a search to storage.
  const [query,setQuery]=useState("")
  const [shelf,setShelf]=useState<ArcadeShelf>("all")
  const returnGame=useRef<ArcadeTitleId|"hero"|"daily"|{created:string}|null>(null)
  const [position,setPosition]=useState<ArcadePoint|undefined>(()=>{
    try{
      const point=JSON.parse(storage?.getItem(rootKey+".dock")??"null")?.point
      return Number.isFinite(point?.x)&&Number.isFinite(point?.y)?{x:point.x,y:point.y}:undefined
    }catch{return undefined}
  })
  const remember=useCallback((point:ArcadePoint|undefined)=>{
    if(storage&&!keep(storage,rootKey+".dock",{point}))setSaving("session")
  },[storage,rootKey])
  const [menu,setMenu]=useState<"sound"|null>(null)
  const [rest,setRest]=useState<"none"|"away"|"break">("none")
  const away=rest!=="none"
  const leave=useCallback(()=>setRest(now=>now==="none"?"away":now),[])
  // A new event interrupts exactly once. Acknowledging a banner never approves a request.
  const [ack,setAck]=useState<string>()
  const event=agentState==="needs_attention"||agentState==="finished"?agentState+":"+(agentEventId??""):""
  const alerted=!!event&&ack!==event
  const wantsControls=useRef(false)
  const loaded=useRef<Element|null>(null)
  const [screen,setScreen]=useState<DocumentVisibilityState>("visible")
  const hidden=screen==="hidden"
  const [revision,newRevision]=useState(0)
  const frame=useRef<HTMLDivElement>(null)
  const home=useRef<HTMLDivElement>(null)
  const drag=useRef<{id:number;dx:number;dy:number}|null>(null)
  const titles=useMemo(()=>Object.fromEntries(order.map(id=>[id,t(`arcade.game.${id}`)])) as Record<ArcadeTitleId,string>,[t])
  const pack=useMemo(()=>orbitPack(orbitUrl||""),[orbitUrl])
  const scores=useArcadeScores(profileKey,ladder,storage)
  const [mood,changeMood]=useState<"idle"|"thinking"|"happy">("idle")
  const resetMood=useRef<number | undefined>(undefined)
  const react=useCallback((next:"thinking"|"happy")=>{
    window.clearTimeout(resetMood.current)
    changeMood(next)
    resetMood.current=window.setTimeout(()=>changeMood("idle"),1350)
  },[])
  const paused=hidden||away||alerted||!!menu
  useLayoutEffect(()=>{
    if(paused||!open)changeMood("idle")
    return ()=>window.clearTimeout(resetMood.current)
  },[paused,open,game])
  const record=useCallback<ArcadeStage["onResult"]>(result=>{scores.record(game,result);if(result.won)react("happy")},[game,scores.record,react])
  const pet=useMemo(()=>companion?{name:companion.name,avatar:companion.renderMood?.(mood)??companion.avatar}:{name:NINJA_NAME,avatar:<BasePet/>},[companion,mood])

  // The workshop sits beside one conversation and waits there while the person is elsewhere.
  const here=buildPort.agentConversationId
  const [pane,setPane]=useState<string>()
  const [brief,setBrief]=useState(()=>readUnsentBrief(rootKey))
  useEffect(()=>{keepUnsentBrief(rootKey,brief)},[rootKey,brief])
  const [outbox,setOutbox]=useState<{text:string;version:1|2;conversation?:string;until:number}>()
  // Made for a message that never left. Another try goes there instead of making one more.
  const waiting=useRef<{place:string;conversation:string}>(undefined)
  const [problem,setProblem]=useState("")
  const library=useCreations(rootKey,storage,locale,buildPort,()=>{setBrief(undefined)})
  const paneHere=!!here&&pane!==undefined&&(pane===""||pane===here||library.job?.conversation===here)
  useLayoutEffect(()=>{if(paneHere&&pane!==here)setPane(here)},[paneHere,pane,here])
  const closePane=()=>{setPane(undefined);library.edit()}
  const workshopTarget=useWorkshopTarget(workshopDock,paneHere,closePane)
  const created=library.items.find(v=>v.id===selected)
  const running:ArcadeItem|undefined=daily?{type:"daily"}:classic?undefined:selected?{type:"made",id:selected}:{type:"lib",id:game}
  const slot=useMemo(()=>open&&!daily&&!classic&&!created?createGameSlot(storage,profileKey,game):null,[open,daily,classic,created,storage,profileKey,game])
  const unsaved=useCallback(()=>setSaving("session"),[])
  const audio=useArcadeAudio(rootKey+".sound",open&&!paused,pack,revision,storage,daily?"daily":classic?"legacy":created?.id??game,unsaved)
  const {mix,adjust,stop}=audio
  const sound=useCallback<ArcadeStage["sound"]>(cue=>{
    if(cue==="star"||cue==="spark"||cue==="win")react("happy")
    audio.cue(cue)
  },[react,audio.cue])
  useLayoutEffect(()=>{
    if(!event){setAck(undefined);return}
    if(alerted){
      if(frame.current?.contains(document.activeElement))frame.current?.querySelector<HTMLButtonElement>('[data-testid="arcade-focus-agent"]')?.focus({preventScroll:true})
      stop()
      setMenu(null)
      leave()
    }
  },[event,alerted,stop])
  const Game=games[game]
  function save(changes:Partial<typeof prefs>) {
    const next={...prefs,...changes}
    setPrefs(next)
    if(storage&&!keep(storage,rootKey,next))setSaving("session")
  }
  // Every press on Arcade in the navigation asks for the first screen.
  const lastPress=useRef(page.presses)
  useLayoutEffect(()=>{
    if(lastPress.current===page.presses)return
    lastPress.current=page.presses
    goHome()
    setShelf("all");setQuery("")
  },[page.presses])
  // Another page came up over a game: it stops there, with its progress kept.
  useLayoutEffect(()=>{
    if(!page.active&&place==="page"){stop();setMenu(null);setPlace("closed")}
  },[page.active,place,stop])
  function goHome(){stop();setMenu(null);setPlace("closed");setView("home");setProblem("")}
  /** From a page back to the list. A game kept in the corner goes on. */
  function toHome(){if(place==="corner"){setView("home");setProblem("")}else goHome()}
  /** Puts away the game that runs. What the page shows stays. */
  function closeGame(){stop();setMenu(null);setPlace("closed")}
  /** The page of one game. Nothing starts here. A game kept in the corner stays there. */
  function openItem(next:ArcadeItem,from:typeof returnGame.current=next.type==="lib"?next.id:next.type==="made"?{created:next.id}:"daily"){
    returnGame.current=from
    setProblem("");setItem(next);setView("item")
    if(place==="page")closeGame()
    page.show()
  }
  const openMade=(game:Creation)=>openItem({type:"made",id:game.id})
  function begin(where:"page"|"corner"="page"){
    setMenu(null);setRest("none");setPlace(where)
    if(where==="page")page.show()
  }
  function start(next:ArcadeItem){
    stop();setItem(next);setView("item")
    setMode(next.type==="daily"?"daily":"game");setSelected(next.type==="made"?next.id:undefined)
    if(next.type==="lib")save({started:true,last:next.id,played:{...prefs.played,[next.id]:Date.now()}})
    else if(next.type==="made")library.update(next.id,{played:Date.now()})
    begin()
  }
  /** Play, pressed by the person: the arrows belong to the game from the first one. */
  function play(next:ArcadeItem){
    wantsControls.current=true
    // "Task complete" was already on screen, often for this very game: it does not stop the game again.
    if(agentState==="finished")setAck(event)
    start(next)
  }
  function openClassic(){wantsControls.current=true;setView("home");setSelected(undefined);setMode("classic");begin()}
  function like(id:ArcadeTitleId){save({fav:prefs.fav.includes(id)?prefs.fav.filter(x=>x!==id):prefs.fav.concat(id)})}
  function openCreate(){goHome();setBrief(keepUnsentBrief(rootKey,brief));setView("create")}
  function showConversation(){
    stop();setMenu(null)
    if(place==="page")setPlace("closed")
    page.leave()
  }
  /** Opens the workshop beside the conversation that made this game, or beside the one on screen. */
  function openWorkshop(conversation?:string,item?:Creation){
    if(conversation!==undefined&&conversation!==here&&places?.mayOpen(conversation)===false){showConversation();return}
    stop();setMenu(null)
    if(place==="page")setPlace("closed")
    setView("home")
    if(item)library.edit(item)
    const found=conversation!==undefined&&conversation!==here?places?.reveal(conversation):conversation===here
    setPane(found?conversation:here??"")
    page.leave()
  }
  /** A game whose conversation was deleted gets a new one, and keeps it. */
  const [moving,setMoving]=useState<string>()
  function changeMade(game:Creation){
    const from=places?.origin(game.conversation)
    if(!places||!from||!("gone" in from)){openWorkshop(game.conversation,game);return}
    if(moving||outbox||library.job)return
    if(!places.mayOpen(from.gone)){showConversation();return}
    setProblem("");setMoving(game.id)
    void places.open(from.gone,game.spec.title,copy.myGames).then(conversation=>{
      library.update(game.id,{conversation})
      library.edit(game)
      setView("home");setPane(conversation)
      page.leave()
    },()=>setProblem(copy.notOpened)).finally(()=>setMoving(undefined))
  }
  function showOrigin(conversation:string){
    if(places?.mayOpen(conversation)===false){showConversation();return}
    if(places?.reveal(conversation))page.leave()
  }
  function send(id:string){
    if(!brief||outbox||library.job)return
    const text=briefText(brief,copy)
    const refused=buildPort.refuseIdea?.(text)??(library.items.length>=maxGames?collectionText(locale).full:undefined)
    if(refused||!places){setProblem(refused??copy.refused);return}
    setProblem("")
    if(!places.mayOpen(id)){showConversation();return}
    library.edit()
    const letter={text,version:isCampaign(brief.template)?2 as const:1 as const,until:Date.now()+SEND_WAIT}
    setOutbox(letter)
    const empty=waiting.current
    const again=empty&&(id===empty.place||id===JSON.stringify([projectOf(empty.conversation)]))&&places.reveal(empty.conversation)
    void (again?Promise.resolve(empty.conversation):places.open(id,briefTitle(brief,copy),copy.myGames)).then(conversation=>{
      if(conversation!==id)waiting.current={place:id,conversation}
      setOutbox({...letter,conversation,until:Date.now()+SEND_WAIT})
      setView("home")
      setPane(conversation)
    },()=>{setOutbox(undefined);setProblem(copy.refused)})
  }
  // One message for one press: it leaves when its conversation is on screen and can take it.
  useEffect(()=>{
    if(!outbox?.conversation)return
    if(here===outbox.conversation&&agentReady){
      setOutbox(undefined)
      if(library.create(outbox.text,outbox.version))waiting.current=undefined
      else setProblem(copy.occupied)
      return
    }
    const timer=window.setTimeout(()=>{setOutbox(undefined);setProblem(copy.occupied)},Math.max(0,outbox.until-Date.now()))
    return ()=>window.clearTimeout(timer)
  },[outbox,here,agentReady])
  // State, not a ref: the check below must see the answer together with what the answer opened.
  const [delivered,deliver]=useState<ArcadeAction>()
  useLayoutEffect(()=>{
    if(!action||action===delivered)return
    if(action.message){
      if(here!==action.message.agentConversationId||library.job)return
      deliver(action)
      const item=library.openMessage(action.message)
      if(!item)setPane(here)
      else if(action.message.edit)openWorkshop(here,item)
      else openMade(item)
    }else if(action.workshop){
      if(here!==action.workshop.conversation)return
      deliver(action)
      const {template}=action.workshop
      library.edit()
      if(template)setBrief(template==="own"?startBrief("stars",true):startBrief(template))
      setPane(here)
    }else{
      deliver(action)
      if(action.short)start({type:"lib",id:game})
    }
  },[action,delivered,library.job,here])
  const breakBudget=useRef<{request:typeof action;remaining:number}>({request:undefined,remaining:0})
  const stopRef=useRef(stop)
  useLayoutEffect(()=>{stopRef.current=stop},[stop])
  useEffect(()=>{
    if(!action?.short||paused||!open)return
    if(breakBudget.current.request!==action)breakBudget.current={request:action,remaining:60_000}
    const budget=breakBudget.current
    if(budget.remaining<=0)return
    const began=performance.now()
    const handle=window.setTimeout(()=>{
      budget.remaining=0
      stopRef.current()
      setMenu(null)
      setRest("break")
    },budget.remaining)
    return ()=>{
      window.clearTimeout(handle)
      if(budget.remaining>0)budget.remaining=Math.max(1,budget.remaining-(performance.now()-began))
    }
  },[action,paused,open])
  // Nothing of Arcade is on screen and nothing is on its way: let the host drop it.
  const idle=!page.active&&!open&&pane===undefined&&!outbox&&!moving&&!library.job
  useEffect(()=>{
    if(idle&&(!action||action===delivered))onClose()
  },[idle,action,delivered,onClose])
  function backToAgent(){
    setAck(event)
    stop()
    setMenu(null)
    leave()
    if(place!=="corner")page.leave()
    onFocusAgent?.()
  }
  function mute(){adjust({quiet:!(mix.quiet||(!mix.music&&!mix.effects)),...(!mix.music&&!mix.effects?{music:24,effects:48}:{})})}
  function toCorner(){wantsControls.current=true;begin("corner");page.leave()}
  function toPage(){wantsControls.current=true;begin()}
  useEffect(()=>{
    if(!open)return
    function blur(){stop();setScreen("hidden")}
    function focus(){setScreen(document.visibilityState)}
    function outside(e:Event) {
      const target=e.target as Element
      // The app draws an open list outside the window it belongs to.
      if(!frame.current||frame.current.contains(target)||target.closest?.("[data-arcade-list]"))return
      wantsControls.current=false
      stop();setMenu(null);leave()
    }
    const change=()=>document.hidden?blur():focus()
    document.addEventListener("visibilitychange",change)
    window.addEventListener("blur",blur)
    window.addEventListener("focus",focus)
    document.addEventListener("pointerdown",outside,true)
    document.addEventListener("focusin",outside,true)
    return ()=>{
      document.removeEventListener("visibilitychange",change)
      window.removeEventListener("blur",blur)
      window.removeEventListener("focus",focus)
      document.removeEventListener("pointerdown",outside,true)
      document.removeEventListener("focusin",outside,true)
    }
  },[stop,open])
  useLayoutEffect(()=>{
    const box=frame.current
    if(!corner||!box)return
    const reflow=()=>setPosition(p=>p?clamp(box,p):undefined)
    const resizeObserver=new ResizeObserver(reflow)
    reflow()
    resizeObserver.observe(box)
    window.addEventListener("resize",reflow)
    return ()=>{resizeObserver.disconnect();window.removeEventListener("resize",reflow)}
  },[corner])
  useLayoutEffect(()=>{
    if(open){if(!away)frame.current?.focus({preventScroll:true});return}
    const id=returnGame.current
    if(!page.active||view!=="home"||!id)return
    returnGame.current=null
    const tile=typeof id==="object"?
      Array.from(home.current?.querySelectorAll<HTMLButtonElement>("[data-testid=created-play]")??[]).find(el=>el.closest<HTMLElement>("[data-creation]")?.dataset.creation===id.created):
      home.current?.querySelector<HTMLButtonElement>(id==="hero"?'[data-testid="arcade-hero-page"]':id==="daily"?'[data-testid="arcade-daily"]':`[data-game="${id}"]`)
    tile?.focus({preventScroll:true})
    tile?.scrollIntoView({block:"nearest"})
  },[place,view,game,classic,selected,daily,page.active])
  function giveControls(){
    // Only an explicit gesture, Play or Resume, transfers keyboard ownership from chat.
    if(!wantsControls.current||away||alerted||hidden||!open||menu)return
    const box=frame.current
    const area=box?.querySelector("[data-running]")
    // A game that is still loading takes the keys when it arrives.
    if(area&&loaded.current!==area)return
    wantsControls.current=false
    const target=area?.querySelector<HTMLElement|SVGSVGElement>('[tabindex="0"]:not(:disabled)')
      ??area?.querySelector<HTMLElement>('[data-card="back"][aria-disabled="false"],[data-arcade-grid]:enabled')
    if(target && !target.closest("[inert]"))target.focus({preventScroll:true})
    else box?.focus({preventScroll:true})
  }
  useEffect(giveControls,[away,alerted,hidden,open,menu,place])
  function grab(e:PointerEvent<HTMLDivElement>){
    if(!corner||e.button!==0||!frame.current||(e.target as Element).closest("button"))return
    const r=frame.current.getBoundingClientRect()
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current={id:e.pointerId,dx:e.clientX-r.left,dy:e.clientY-r.top}
  }
  function move(e:PointerEvent<HTMLDivElement>){
    const start=drag.current
    if(!start||start.id!==e.pointerId||!frame.current)return
    setPosition(clamp(frame.current,{x:e.clientX-start.dx,y:e.clientY-start.dy}))
  }
  function end(e:PointerEvent<HTMLDivElement>){
    const from=drag.current
    if(!from||from.id!==e.pointerId||!frame.current)return
    drag.current=null
    const box=frame.current
    const pt=clamp(box,{x:e.clientX-from.dx,y:e.clientY-from.dy})
    const snap=(n:number,edge:number)=>n<22?6:edge-n<22?edge-6:n
    const next=clamp(box,{x:snap(pt.x,window.innerWidth-box.offsetWidth),y:snap(pt.y,window.innerHeight-box.offsetHeight)})
    remember(next)
    setPosition(next)
  }
  // Manual placements stay under the player's control.
  const inset = Math.min(Math.max(composerInset,13), Math.max(13,typeof window==='undefined'?13:window.innerHeight-440))
  // Only the pixels come from here. Arcade.module.css says what each place does with them.
  useLayoutEffect(()=>{
    const dock=corner?frame.current?.style:undefined
    dock?.setProperty("--dock-x",(position?.x??0)+"px")
    dock?.setProperty("--dock-y",(position?.y??0)+"px")
    dock?.setProperty("--dock-inset",inset+"px")
  },[corner,position,inset])

  const muted=mix.quiet||(!mix.music&&!mix.effects)
  const iconButton=(name:ArcadeGlyph,label:string,cb:()=>void,test?:string,hint=label)=>
    <Button variant="ghost" size="icon-sm" type="button" onClick={cb} aria-label={label} title={hint} data-testid={test}><Icon name={name}/></Button>
  const soundButtons=<>
    {iconButton(muted?"mute":"volume",muted?t("arcade.audio.unmute"):t("arcade.audio.mute"),mute,"arcade-mute")}
    {iconButton("sliders",t("arcade.audio.settings"),()=>setMenu(menu?null:"sound"),"arcade-audio")}
  </>
  const title=daily?dailyTitle(locale):created?.spec.title??(classic?t("arcade.library.classics"):titles[game])
  const alert=alerted&&<div className={s.agentAlert} role="status" data-testid="arcade-attention">
    <span title={agentReason?t("arcade.agent.approval")+" · "+agentReason:undefined}>{agentState==="needs_attention"&&agentReason?<bdi>{agentReason}</bdi>:agentState==="needs_attention"?(agentQuestion?t("arcade.agent.question"):t("arcade.agent.approval")):t("arcade.agent.finished")}</span>
    <Button variant="native" size="unstyled" type="button" data-testid="arcade-focus-agent" onClick={backToAgent}>{agentState==="needs_attention"?t("arcade.agent.back"):t("arcade.agent.view")}</Button>
  </div>
  const unkept=(keeping==="session"||saving==="session")&&<p role="status" className={p.note}>{t("arcade.save.unavailable")} {t("arcade.save.session")}</p>
  const loading=<p role="status" className={p.note}>{t("arcade.loading")}</p>
  const scope={lang:locale,dir:textDirection(locale)}
  const stage=<>
    {alert}
    {menu&&<><div className={s.catcher} onClick={()=>setMenu(null)}/>
      <div className={s.menu} data-arcade-list="">
        <label>{t("arcade.audio.muteAll")}<Checkbox checked={mix.quiet} onChange={mute}/></label>
        {(["music","effects"] as const).map(field=><label key={field}>{field==="music"?t("arcade.audio.music"):t("arcade.audio.effects")}
          <Range min="0" max="100" step="1" value={mix[field]} onChange={e=>adjust({[field]:Number(e.target.value),quiet:false})}/><span>{mix[field]}</span></label>)}
        <small>{audio.denied?t("arcade.audio.blocked"):t("arcade.audio.hint")}</small>
        {corner&&position&&<Button variant="native" size="unstyled" type="button" onClick={()=>{setPosition(undefined);remember(undefined);setMenu(null)}}><Icon name="move"/>{t("arcade.resetPosition")}</Button>}
      </div></>}
    {slot&&<SaveNotice slot={slot} t={t}/>}
    <div className={s.playArea} data-running={daily?"daily":created?"created":classic?"legacy":game} data-mood={mood} data-paused={paused} inert={alerted||away} key={daily?"daily":created?created.id:classic?"legacy":game}>
      <GameBoundary failed={created?()=>library.playerError(created):undefined} fallback={<div className={s.error}><p>{t("arcade.gameError")}</p>
        {created&&<Button variant="outline" type="button" onClick={()=>openWorkshop(created.conversation,created)}>{copy.changeThis}</Button>}
        <Button variant="outline" type="button" onClick={()=>{goHome();page.show()}}>{ARCADE_NAME}</Button></div>}>
        <Suspense fallback={<div className={s.error} role="status">{t("arcade.loading")}</div>}>
          {daily?<Daily rootKey={rootKey} storage={storage} locale={locale} paused={paused} onSound={sound}/>:created?<Player embedded onSound={sound} game={created.spec} locale={locale} paused={paused} resume={created.progress}
            onSave={progress=>library.update(created.id,{progress})}
            onFinish={(score,won)=>{if(won){react("happy");library.update(created.id,{best:score})}}}
            onError={()=>{library.playerError(created);openWorkshop(created.conversation,created)}}/>:classic&&Legacy?<Legacy paused={paused} onWin={()=>react("happy")}/>:slot&&<Game locale={t.locale} paused={paused} onMood={react} storageKey={slot.key} saves={slot.saves}
            sound={sound} companion={pet} onResult={record}/>}
          <Arrived tell={()=>{loaded.current=frame.current?.querySelector("[data-running]")??null;giveControls()}}/>
        </Suspense>
      </GameBoundary>
    </div>
    {(away||alerted)&&!hidden&&<Button variant="native" size="unstyled" type="button" className={s.resume} data-testid="arcade-resume" onClick={()=>{wantsControls.current=true;setAck(event);setRest("none")}}><strong>{alerted?t("arcade.agent.paused"):rest==="break"?gameCopy(locale,breakText).done:t("arcade.paused")}</strong><span><Icon name="play"/>{t("arcade.resume")}</span></Button>}
  </>
  /** Escape walks back one step inside Arcade and never leaves its page. */
  const steps=(back:()=>void)=>(e:KeyboardEvent<HTMLElement>)=>{
    if(e.key!=="Escape"||e.defaultPrevented||e.nativeEvent.isComposing)return
    e.preventDefault()
    if(menu)setMenu(null)
    else back()
  }
  const first={label:ARCADE_NAME,onClick:toHome}
  const sending=!!outbox||!!library.job
  const create=<Suspense fallback={loading}><Create key={brief?"details":"pick"} copy={copy} locale={locale} brief={brief} change={next=>{setBrief(next);setProblem("")}}
    places={places} here={paneHere&&!page.active?here:undefined} sending={sending} problem={problem||library.error} send={send}/></Suspense>
  const mine={library,copy,t,open:openMade,edit:changeMade,openJob:()=>openWorkshop(library.job?.conversation)}
  const found=query.trim()?library.items.filter(item=>matchesTitle(item.spec.title,query)):library.items
  const chips:{value:ArcadeShelf;label:string;count?:number}[]=[{value:"all",label:copy.all},{value:"mine",label:copy.mine,count:library.items.length},
    {value:"favorites",label:t("arcade.library.favorites"),count:prefs.fav.length},{value:"scores",label:t("arcade.tabs.personal")},{value:"packs",label:t("arcade.tabs.packs")}]
  const shown=item?.type==="made"?library.items.find(game=>game.id===item.id):undefined
  const back=running?()=>openItem(running,returnGame.current):goHome
  const itemPage={copy,t,locale,names:titles,open:(id:ArcadeTitleId)=>openItem({type:"lib",id})}
  const origin=shown&&places?.origin(shown.conversation)
  const itemView=view!=="item"||!item||item.type==="made"&&!shown?undefined:
    item.type==="lib"?{title:titles[item.id],subtitle:copy.comes,
      action:<Button variant="outline" type="button" aria-pressed={prefs.fav.includes(item.id)} data-testid="game-page-like" onClick={()=>like(item.id)}><Icon name="heart" fill={prefs.fav.includes(item.id)}/>{t("arcade.library.favorite")}</Button>,
      body:<LibraryPage key={item.id} {...itemPage} id={item.id} best={scores.best(item.id)} played={prefs.played[item.id]} storage={storage} profileKey={profileKey} start={()=>play(item)}/>}:
    item.type==="daily"?{title:dailyTitle(locale),subtitle:copy.everyDay,action:undefined,
      body:<DailyPage key="daily" {...itemPage} rootKey={rootKey} storage={storage} start={()=>play(item)}/>}:
    shown&&{title:shown.spec.title,subtitle:origin&&"title" in origin?`${copy.yours} · ${origin.project}`:copy.yours,action:undefined,
      body:<MadePage key={shown.id} {...itemPage} game={shown} origin={origin} busy={library.job||moving?"busy":"free"} problem={problem} start={()=>play(item)}
        restart={()=>library.restart(shown.id)} change={()=>changeMade(shown)} reveal={()=>{if(shown.conversation)showOrigin(shown.conversation)}} remove={()=>{goHome();library.remove(shown.id)}}/>}
  const screenView=place==="page"?<Frame title={copy.playing} subtitle={copy.leaving} page="play" path={[first,...running?[{label:title,onClick:back}]:[]]}
    action={<div className={p.row} data-arcade-list="">
      {agentState==="working"&&<span className={s.working} role="status" data-testid="arcade-working" aria-label={t("arcade.agent.working")} title={t("arcade.agent.working")}/>}
      {soundButtons}
      {created&&<Button variant="outline" type="button" data-testid="arcade-edit-game" onClick={()=>changeMade(created)}>{copy.changeThis}</Button>}
      <Button variant="outline" type="button" title={copy.cornerHint} data-testid="arcade-corner" onClick={toCorner}><Icon name="compact"/>{copy.corner}</Button>
    </div>}>
    <div className={s.shell+" "+p.page} {...scope} data-testid="arcade" onKeyDown={steps(back)}>
      <div className={s.dock} data-size="page" tabIndex={-1} ref={frame} role="region" aria-label={title} data-testid="arcade-dock">{stage}</div>
    </div>
  </Frame>:itemView?<Frame title={itemView.title} subtitle={itemView.subtitle} page={item?.type==="daily"?"daily":item?.id} path={[first]} action={itemView.action}>
    <div className={s.shell+" "+p.page} {...scope} data-testid="arcade" onKeyDown={steps(toHome)}>{alert}{unkept}{itemView.body}</div>
  </Frame>:view==="create"?<Frame title={copy.create} subtitle={copy.createIntro} page="create" path={[first]}>
    <div className={s.shell+" "+p.page} {...scope} data-testid="arcade" onKeyDown={steps(()=>brief?setBrief(undefined):goHome())}>{create}</div>
  </Frame>:<Frame title={ARCADE_NAME} subtitle={copy.intro}
    action={<Button type="button" data-testid="arcade-create-game" onClick={openCreate}><Icon name="create"/>{copy.create}</Button>}
    search={shelf!=="scores"&&shelf!=="packs"&&<SearchField className={p.search} size="sm" value={query} placeholder={t("arcade.library.find")} aria-label={t("arcade.library.search")} data-testid="arcade-search"
        onValueChange={setQuery} onKeyDown={event=>{
          if(event.nativeEvent.isComposing)return
          if(event.key==="Escape"&&query){event.preventDefault();setQuery("")}
          if(event.key!=="ArrowDown"||event.altKey||event.metaKey||event.ctrlKey)return
          const first=home.current?.querySelector<HTMLButtonElement>("[data-testid=created-play],[data-game]")
          if(first){event.preventDefault();first.focus()}
        }}/>}
    filters={<ChipGroup ariaLabel={t("arcade.title")} value={shelf} onValueChange={setShelf} options={chips.map(chip=>({...chip,testId:"arcade-chip-"+chip.value}))}/>}>
    <div className={s.shell+" "+p.page} {...scope} data-testid="arcade" ref={home}>
      {alert}{unkept}
      {shelf==="scores"?<Suspense fallback={loading}><ArcadeScores scores={scores} initialGame={game} names={titles} locale={t.locale} translate={t} play={id=>openItem({type:"lib",id})}/></Suspense>:
       shelf==="packs"?<Packs t={t} names={titles} play={id=>openItem({type:"lib",id})} pack={pack} available={!!orbitUrl} changed={()=>newRevision(r=>r+1)}/>:
       <Home shelf={shelf} query={query} mine={{...mine,items:found}} names={titles} game={game} started={prefs.started} best={scores.best} favorites={prefs.fav} like={like}
         daily={<DailyCard rootKey={rootKey} storage={storage} locale={locale} label={copy.openPage} onOpen={()=>openItem({type:"daily"})}/>} classics={Legacy?openClassic:undefined}
         open={(id,hero)=>openItem({type:"lib",id},hero?"hero":id)} play={id=>{returnGame.current="hero";play({type:"lib",id})}}/>}
    </div>
  </Frame>
  const project=here&&projectOf(here)
  const jobHere=library.job?.conversation===here
  const workshop=<div className={s.shell+" "+p.page+" "+p.pane} {...scope} data-testid="arcade-pane" onKeyDown={e=>e.stopPropagation()}>
    {alert}{unkept}
    <Suspense fallback={loading}><GamePane library={library} copy={copy} t={t} locale={locale} name={brief?briefTitle(brief,copy):""}
      step={outbox?0:jobHere?agentState==="working"?1:agentState==="finished"?2:0:undefined}
      games={library.items.filter(item=>item.conversation&&projectOf(item.conversation)===project)} open={openMade}
      meanwhile={()=>{goHome();page.show()}} sound={sound}>{create}</GamePane></Suspense>
  </div>
  return <ArcadeModal close={t("arcade.close")} onClose={page.leave}>
    {page.active&&screenView}
    {corner&&createPortal(<section className={s.shell} {...scope} data-testid="arcade-floating" onKeyUp={e=>e.stopPropagation()}
      onKeyDown={e=>{e.stopPropagation();steps(closeGame)(e)}}>
      <div className={s.dock} data-size="small" tabIndex={-1} ref={frame} data-testid="arcade-dock" role="region" aria-label={title}
        data-place={position?"free":composerInset>0?"above-composer":undefined}
        onMouseDownCapture={e=>{
          const el=document.activeElement
          if(el instanceof HTMLElement&&!frame.current?.contains(el)&&
            (el.isContentEditable||el.matches("input,textarea"))&&!(e.target as Element).closest("input,select,textarea")) e.preventDefault()
        }}>
        <div className={s.handle} data-testid="arcade-handle" onPointerDown={grab} onPointerMove={move}
          onLostPointerCapture={()=>{drag.current=null}} onPointerUp={end} onPointerCancel={()=>{drag.current=null}}>
          <b>{title}</b>
          {agentState==="working"&&<span className={s.working} role="status" data-testid="arcade-working" aria-label={t("arcade.agent.working")} title={t("arcade.agent.working")}/>}
          {soundButtons}
          {iconButton("expand",copy.open,toPage,"arcade-expand")}
          {iconButton("x",t("arcade.close"),closeGame,"arcade-close-game",copy.closeHint)}
        </div>
        {stage}
      </div>
    </section>,document.body)}
    {workshopTarget&&createPortal(workshop,workshopTarget)}
    {workshopTarget===null&&!page.active&&<ArcadeModal close={t("arcade.close")} onClose={closePane}><ArcadeWindow title={copy.create}>{workshop}</ArcadeWindow></ArcadeModal>}
  </ArcadeModal>
}
/** The project a conversation belongs to: both travel as one key. */
function projectOf(conversation:string):string|undefined {
  try {
    const parts:unknown=JSON.parse(conversation)
    return Array.isArray(parts)&&typeof parts[0]==="string"?parts[0]:undefined
  } catch { return undefined }
}

function SaveNotice({slot,t}:{slot:ReturnType<typeof createGameSlot>;t:ArcadeTranslator}) {
  const issue=useSyncExternalStore(slot.subscribe,slot.status,slot.status)
  if(!issue)return null
  const label=issue==="changed" ? t("arcade.save.changed") : issue==="version" ? t("arcade.save.version") : t("arcade.save.unavailable")
  return <div className={s.saveNotice} role="status">{label} {t("arcade.save.session")}</div>
}
