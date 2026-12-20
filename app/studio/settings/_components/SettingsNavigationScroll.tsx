"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { ChevronDown, ChevronUp } from "@/components/ui/icons"

/** Faded, partly visible rows suggest continuation without a scrollbar. */
export function SettingsNavigationScroll({children}:{children:ReactNode}) {
  const scroll=useRef<HTMLDivElement>(null)
  const content=useRef<HTMLDivElement>(null)
  const [edges,setEdges]=useState({top:false,bottom:false})
  useEffect(()=>{
    const el=scroll.current
    if(!el)return
    const update=()=>setEdges(current=>{
      const top=el.scrollTop>2, bottom=el.scrollTop+el.clientHeight<el.scrollHeight-2
      return current.top===top&&current.bottom===bottom?current:{top,bottom}
    })
    const observer=new ResizeObserver(update)
    observer.observe(el)
    if(content.current)observer.observe(content.current)
    el.addEventListener('scroll',update,{passive:true});update()
    return()=>{observer.disconnect();el.removeEventListener('scroll',update)}
  },[])
  return <div className="relative min-h-0 flex-1">
    <div ref={scroll} data-testid="settings-navigation-scroll" data-settings-scroll-region="" className="h-full overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      style={{maskImage:`linear-gradient(to bottom,${edges.top?'transparent':'black'} 0,black 28px,black calc(100% - 32px),${edges.bottom?'transparent':'black'} 100%)`}}>
      <div ref={content} className="space-y-4 pb-3 [@media(max-height:700px)]:space-y-2">{children}</div>
    </div>
    {edges.top?<ChevronUp aria-hidden className="pointer-events-none absolute top-0 left-1/2 size-[var(--cv-icon)] -translate-x-1/2 text-[var(--cv-fg-muted)]"/>:null}
    {edges.bottom?<ChevronDown aria-hidden className="pointer-events-none absolute bottom-0 left-1/2 size-[var(--cv-icon)] -translate-x-1/2 text-[var(--cv-fg-muted)]"/>:null}
  </div>
}
