"use client"

import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { translateCodevalancheSettings as settingsT } from '@/lib/localization/codevalancheSettingsLocalization'
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from '@/lib/ui/settings-layout-styles'
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

const ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/terminal-command")
type State = {installed:boolean;available:boolean}
function readState(value: unknown): State | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  return record.ok === true && typeof record.installed === 'boolean' && typeof record.available === 'boolean'
    ? {installed:record.installed,available:record.available} : null
}
export function CodevalancheTerminalCommandRow() {
  const [state,setState] = useState<State|null>(null)
  const [busy,setBusy] = useState(false)
  const [failed,setFailed] = useState(false)
  const pending = useRef(false)
  useEffect(()=>{
    const controller = new AbortController()
    void requestCodevalancheRoute(ENDPOINT,{cache:'no-store',signal:controller.signal}).then(async response=>{
      if (response.ok && !controller.signal.aborted) setState(readState(await response.json()))
    }).catch(()=>undefined)
    return ()=>controller.abort()
  },[])
  async function change() {
    if (!state || pending.current) return
    pending.current=true;setBusy(true);setFailed(false)
    try {
      const response=await requestCodevalancheRoute(ENDPOINT,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:state.installed?'remove':'install'})})
      const next=response.ok?readState(await response.json()):null
      if (!next) throw Error('terminal_command_unavailable')
      setState(next)
    } catch {setFailed(true)} finally {pending.current=false;setBusy(false)}
  }
  if (!state?.available) return null
  return <section className={SETTINGS_CARD_CLASS} aria-label={settingsT('settings.terminal.title')}>
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <div className="min-w-0">
        <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT('settings.terminal.title')}</div>
        <p className={SETTINGS_ROW_DESCRIPTION_CLASS} role="status">{settingsT(busy?'settings.terminal.busy':failed?'settings.terminal.failed':state.installed?'settings.terminal.installed':'settings.terminal.hint')}</p>
      </div>
      {!busy?<Button type="button" variant="secondary" className="shrink-0" onClick={()=>void change()}>{settingsT(state.installed?'settings.terminal.remove':'settings.terminal.add')}</Button>:null}
    </div>
  </section>
}
