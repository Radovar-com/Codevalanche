'use client'

import * as React from 'react'
import { flushSync } from 'react-dom'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { translateCodevalancheStudio as studioT } from '@/lib/localization/codevalancheStudioLocalization'
import { useCodevalancheTextDirection } from '@/lib/localization/codevalancheLocalizationRuntime'
import type { CodevalancheDiffStatScope, CodevalancheDiffStatsSnapshot } from '@/lib/codevalanche/workspace/diff-stats/diffStatTypes'
import { buildCodevalancheStudioDiffStatsPopoverView, codevalancheStudioDiffStatsScopeKey, type CodevalancheStudioDiffStatsFreshness, type CodevalancheStudioDiffStatsPopoverMode, type CodevalancheStudioDiffStatsPopoverView } from './codevalancheStudioDiffStatsPopoverModel'
import { positionCodevalancheStudioDiffStatsPopover } from './codevalancheStudioDiffStatsPopoverPosition'

export { CodevalancheStudioDiffStatsTrigger } from './CodevalancheStudioDiffStatsTrigger'
export type Mode = CodevalancheStudioDiffStatsPopoverMode
export type { CodevalancheStudioDiffStatsPopoverMode }
const CODEVALANCHE_DIFF_STATS_PREVIEW_OPEN_MS=200
const CODEVALANCHE_DIFF_STATS_PREVIEW_CLOSE_MS=150

type ButtonElement=React.ReactElement<React.ComponentPropsWithRef<'button'>>
type Props={
  scope:CodevalancheDiffStatScope
  snapshot:CodevalancheDiffStatsSnapshot|null
  freshness:CodevalancheStudioDiffStatsFreshness
  lastReadAt:string|null
  mode:Mode
  onModeChange:(mode:Mode)=>void
  parentOpen:boolean
  onReload?:()=>void
  untrackedCountCompleteness?:'exact'|'lower_bound'
  children:ButtonElement
}

function StatsBody({view}:{view:CodevalancheStudioDiffStatsPopoverView}) {
  const metrics=[view.subtotal,view.total].filter((row):row is NonNullable<typeof row>=>row!==null)
  return <>
    {view.status?<p className="text-[11px] leading-[1.3] text-[var(--cv-fg-muted)]">{view.status}</p>:null}
    {view.rows.length>0||metrics.length>0?<table className="w-full table-fixed border-collapse text-start text-[11.5px] tabular-nums">
      <colgroup><col style={{width:'38%'}}/><col style={{width:'31%'}}/><col style={{width:'31%'}}/></colgroup>
      <thead><tr>{view.columns.map((label,index)=><th key={index} scope="col" className={index===0?'pb-1 text-start text-[10.5px] font-medium uppercase tracking-[0.03em] text-[var(--cv-fg-muted)]':'pb-1 ps-1 text-end text-[10.5px] font-medium uppercase tracking-[0.03em] text-[var(--cv-fg-muted)]'}>{label}</th>)}</tr></thead>
      <tbody>{view.rows.map(row=><tr key={row.category}><th scope="row" className="py-0.5 text-start font-normal [overflow-wrap:anywhere]">{row.label}</th><td className="ps-1 text-end text-[var(--cv-success)] [overflow-wrap:anywhere]">{row.added}</td><td className="ps-1 text-end text-[var(--cv-danger)] [overflow-wrap:anywhere]">{row.deleted}</td></tr>)}</tbody>
      <tfoot>{metrics.map((row,index)=><tr key={index} className="border-t border-[var(--cv-border-subtle)]"><th scope="row" className="pt-1.5 pb-0.5 text-start font-medium [overflow-wrap:anywhere]">{row.label}</th><td className="ps-1 pt-1.5 pb-0.5 text-end font-medium [overflow-wrap:anywhere]">{row.added}</td><td className="ps-1 pt-1.5 pb-0.5 text-end font-medium [overflow-wrap:anywhere]">{row.deleted}</td></tr>)}</tfoot>
    </table>:null}
    {view.footers.map((text,index)=><p key={index} className="text-[11px] leading-[1.3] text-[var(--cv-fg-muted)] [overflow-wrap:anywhere]">{text}</p>)}
  </>
}

export function CodevalancheStudioDiffStatsPopover({scope,snapshot,freshness,lastReadAt,mode,onModeChange,parentOpen,onReload,untrackedCountCompleteness,children}:Props) {
  const direction=useCodevalancheTextDirection()
  const triggerRef=React.useRef<HTMLButtonElement|null>(null)
  const contentRef=React.useRef<HTMLDivElement|null>(null)
  const [contentNode,setContentNode]=React.useState<HTMLDivElement|null>(null)
  const setContentRef=React.useCallback((node:HTMLDivElement|null)=>{contentRef.current=node;setContentNode(node)},[])
  const openTimer=React.useRef<ReturnType<typeof setTimeout>|null>(null)
  const closeTimer=React.useRef<ReturnType<typeof setTimeout>|null>(null)
  const suppressFocusPreview=React.useRef(false)
  const scopeKey=codevalancheStudioDiffStatsScopeKey(scope)
  const acceptedScope=React.useRef(scopeKey)
  const visibleMode=parentOpen&&acceptedScope.current===scopeKey?mode:'closed'
  const open=visibleMode!=='closed'
  const view=buildCodevalancheStudioDiffStatsPopoverView({scope,snapshot,freshness,lastReadAt,mode:visibleMode,untrackedCountCompleteness})
  const [position,setPosition]=React.useState({left:8,top:8,width:244,maxHeight:400})
  const clearTimers=React.useCallback(()=>{
    if(openTimer.current!==null)clearTimeout(openTimer.current)
    if(closeTimer.current!==null)clearTimeout(closeTimer.current)
    openTimer.current=null;closeTimer.current=null
  },[])
  React.useLayoutEffect(()=>{
    if(!parentOpen||acceptedScope.current!==scopeKey) {
      acceptedScope.current=scopeKey;clearTimers();suppressFocusPreview.current=true
      if(mode!=='closed')onModeChange('closed')
    }
  },[scopeKey,parentOpen,mode,onModeChange,clearTimers])
  React.useEffect(()=>clearTimers,[clearTimers])

  const close=React.useCallback((restoreFocus=false)=>{
    clearTimers();suppressFocusPreview.current=true
    flushSync(()=>onModeChange('closed'))
    if(restoreFocus&&parentOpen&&triggerRef.current?.isConnected&&!triggerRef.current.closest('[inert]'))triggerRef.current.focus({preventScroll:true})
  },[clearTimers,onModeChange,parentOpen])
  React.useEffect(()=>{
    if(!open)return
    const onEscape=(event:KeyboardEvent)=>{
      if(event.key!=='Escape'||event.isComposing)return
      event.preventDefault();event.stopPropagation();close(true)
    }
    const onOutside=(event:PointerEvent)=>{
      if(triggerRef.current?.contains(event.target as Node)||contentRef.current?.contains(event.target as Node))return
      close()
    }
    document.addEventListener('keydown',onEscape,true)
    document.addEventListener('pointerdown',onOutside,true)
    return ()=>{document.removeEventListener('keydown',onEscape,true);document.removeEventListener('pointerdown',onOutside,true)}
  },[open,close])

  React.useLayoutEffect(()=>{
    if(visibleMode!=='pinned')return
    const update=()=>{
      const anchor=triggerRef.current?.getBoundingClientRect(),content=contentRef.current
      if(!anchor||!content)return
      const panelRect=triggerRef.current?.closest('[data-codevalanche-activity-panel]')?.getBoundingClientRect() ?? null
      const viewport={width:document.documentElement.clientWidth,height:document.documentElement.clientHeight}
      const next=positionCodevalancheStudioDiffStatsPopover({anchor,contentSize:{width:Math.min(244,viewport.width-16),height:content.scrollHeight},viewport,direction,panelRect})
      setPosition(previous=>previous.left===next.left&&previous.top===next.top&&previous.width===next.width&&previous.maxHeight===next.maxHeight?previous:next)
    }
    update()
    window.addEventListener('resize',update)
    window.addEventListener('scroll',update,true)
    const observer=new ResizeObserver(update)
    if(contentRef.current)observer.observe(contentRef.current)
    return ()=>{window.removeEventListener('resize',update);window.removeEventListener('scroll',update,true);observer.disconnect()}
  },[visibleMode,direction,view.accessibleSummary,contentNode])

  const requestPreview=()=>{
    clearTimers()
    if(!parentOpen||visibleMode==='pinned')return
    openTimer.current=setTimeout(()=>{openTimer.current=null;onModeChange('preview')},CODEVALANCHE_DIFF_STATS_PREVIEW_OPEN_MS)
  }
  const leave=()=>{
    clearTimers()
    if(visibleMode==='pinned')return
    closeTimer.current=setTimeout(()=>{closeTimer.current=null;onModeChange('closed')},CODEVALANCHE_DIFF_STATS_PREVIEW_CLOSE_MS)
  }
  const activate=()=>{clearTimers();suppressFocusPreview.current=true;if(visibleMode==='pinned')close();else if(parentOpen)onModeChange('pinned')}
  const child=React.Children.only(children)
  const trigger=React.cloneElement(child,{
    ref:(node:HTMLButtonElement|null)=>{triggerRef.current=node;const ref=child.props.ref;if(typeof ref==='function')ref(node);else if(ref)ref.current=node},
    'data-codevalanche-activity-portal':open?'':undefined,
    'aria-haspopup':visibleMode==='pinned'?'dialog':undefined,
    'aria-expanded':open,
    onPointerEnter:event=>{child.props.onPointerEnter?.(event);if(event.pointerType!=='touch'){suppressFocusPreview.current=false;requestPreview()}},
    onPointerLeave:event=>{child.props.onPointerLeave?.(event);leave()},
    onFocus:event=>{child.props.onFocus?.(event);if(!suppressFocusPreview.current)requestPreview()},
    onBlur:event=>{child.props.onBlur?.(event);suppressFocusPreview.current=false;leave()},
    onClick:event=>{child.props.onClick?.(event);event.stopPropagation();if(!event.defaultPrevented)activate()},
    onKeyDown:event=>{child.props.onKeyDown?.(event);if(!event.defaultPrevented&&(event.key==='Enter'||event.key===' ')){event.preventDefault();event.stopPropagation();activate()}},
  } as React.ComponentPropsWithRef<'button'>)
  return <Dialog open={visibleMode==='pinned'} modal={false} onOpenChange={next=>{if(!next&&visibleMode==='pinned')close()}}>
    <TooltipProvider delayDuration={CODEVALANCHE_DIFF_STATS_PREVIEW_OPEN_MS}><Tooltip open={visibleMode==='preview'} onOpenChange={()=>{}}>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      {visibleMode==='preview'?<TooltipContent ref={setContentRef} aria-label={view.accessibleSummary} variant="surface" side={direction==='rtl'?'right':'left'} align="start" sideOffset={8} collisionPadding={8} dir={direction} data-codevalanche-activity-portal="" onPointerEnter={clearTimers} onPointerLeave={leave} className="grid max-h-[calc(100dvh-16px)] w-[228px] max-w-[calc(100vw-16px)] gap-1 overflow-y-auto rounded-[var(--cv-radius-panel)] p-2 text-[11px] font-normal leading-[1.3]">
        <h3 className="text-[12px] font-semibold [overflow-wrap:anywhere]">{view.title}</h3><p className="text-[11px] text-[var(--cv-fg-muted)]">{view.scopeDescription}</p><StatsBody view={view}/>
      </TooltipContent>:null}
    </Tooltip></TooltipProvider>
    {visibleMode==='pinned'?<DialogContent ref={setContentRef} presentation="anchored" triggerRef={triggerRef} showCloseButton={false} data-codevalanche-activity-portal="" dir={direction} tabIndex={-1} style={{...position,maxWidth:'calc(100vw - 16px)','--ui-dialog-max-height':`${position.maxHeight}px`} as React.CSSProperties} className="grid gap-1.5 overflow-y-auto rounded-[var(--cv-radius-panel)] p-2.5 text-[11.5px] leading-[1.35] outline-none" onOpenAutoFocus={event=>{event.preventDefault();contentRef.current?.focus({preventScroll:true})}} onCloseAutoFocus={event=>event.preventDefault()} onInteractOutside={event=>{if(triggerRef.current?.contains(event.target as Node))event.preventDefault()}} onEscapeKeyDown={event=>{event.preventDefault();close(true)}}>
      <DialogTitle className="text-[12px] font-semibold [overflow-wrap:anywhere]">{view.title}</DialogTitle><DialogDescription className="text-[11px] leading-[1.3]">{view.scopeDescription}</DialogDescription><StatsBody view={view}/>
      {onReload&&view.canReload?<Button variant="ghost" size="sm" onClick={onReload} className="justify-self-start">{studioT('studio.remaining.retry')}</Button>:null}
    </DialogContent>:null}
  </Dialog>
}
