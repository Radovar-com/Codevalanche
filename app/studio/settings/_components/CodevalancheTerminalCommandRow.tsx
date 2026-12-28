"use client"

import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { translateCodevalancheSettings as settingsT } from '@/lib/localization/codevalancheSettingsLocalization'
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from '@/lib/ui/settings-layout-styles'
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { terminalCommandReadRequest, terminalCommandWriteRequest } from "../../../../lib/generated/contracts/workspace-routes/desktop-information-routes.ts"
import { terminalCommandRead200, terminalCommandWriteBody, terminalCommandWriteResponses } from "../../../../lib/generated/contracts/workspace-routes/desktop-information.ts"
import type { z } from "zod"

const ENDPOINT = terminalCommandReadRequest.path
type State = z.output<typeof terminalCommandRead200>
type CommandRowTrouble = "invalid" | "refused" | "unavailable"
type TerminalRowAnswer = { status: "ready"; state: State } | { status: CommandRowTrouble }

async function readState(response: Response): Promise<TerminalRowAnswer> {
  if (!response.ok) return { status: response.status >= 400 && response.status < 500 ? "refused" : "unavailable" }
  if (response.status !== terminalCommandReadRequest.statuses[0]) return { status: "invalid" }
  const value: unknown = await response.json()
  const result = terminalCommandRead200.safeParse(value)
  if (!result.success || !value || typeof value !== "object" || "error" in value || "issues" in value ||
      "code" in value || "errorInfo" in value || "reason" in value) return { status: "invalid" }
  return { status: "ready", state: result.data }
}

async function writeState(installed: boolean): Promise<TerminalRowAnswer> {
  const request = terminalCommandWriteRequest
  const body = JSON.stringify(terminalCommandWriteBody.parse({ action: installed ? "remove" : "install" }))
  const response = await requestCodevalancheRoute(request.path, {
    method: request.method, headers: { "content-type": "application/json" }, body,
  })
  const raw: unknown = await response.json()
  const shape = terminalCommandWriteResponses.get(response.status)
  if (!shape) return { status: response.status >= 500 ? "unavailable" : "invalid" }
  const answer = shape.safeParse(raw)
  if (!answer.success) return { status: "invalid" }
  if (!answer.data.ok) {
    return { status: response.status === request.unavailable ? "unavailable" : "refused" }
  }
  return { status: "ready", state: answer.data }
}

export function CodevalancheTerminalCommandRow() {
  const [state,setState] = useState<State|null>(null)
  const [busy,setBusy] = useState(false)
  const [failure,setFailure] = useState<CommandRowTrouble|null>(null)
  const pending = useRef(false)
  useEffect(()=>{
    const controller = new AbortController()
    void requestCodevalancheRoute(ENDPOINT, { method: terminalCommandReadRequest.method, cache: "no-store", signal: controller.signal })
      .then(readState).then(result => {
        if (controller.signal.aborted) return
        if (result.status === "ready") { setState(result.state); setFailure(null) }
        else setFailure(result.status)
      }).catch(error => {
        if (!controller.signal.aborted) setFailure(error instanceof SyntaxError ? "invalid" : "unavailable")
      })
    return ()=>controller.abort()
  },[])
  async function change() {
    if (!state || pending.current) return
    pending.current=true;setBusy(true);setFailure(null)
    try {
      const next = await writeState(state.installed)
      if (next.status === "ready") setState(next.state)
      else setFailure(next.status)
    } catch (error) { setFailure(error instanceof SyntaxError ? "invalid" : "unavailable") } finally {pending.current=false;setBusy(false)}
  }
  if (!state?.available) return null
  return <section className={SETTINGS_CARD_CLASS} aria-label={settingsT('settings.terminal.title')}>
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <div className="min-w-0">
        <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT('settings.terminal.title')}</div>
        <p className={SETTINGS_ROW_DESCRIPTION_CLASS} role="status">{settingsT(busy?'settings.terminal.busy':failure?'settings.terminal.failed':state.installed?'settings.terminal.installed':'settings.terminal.hint')}</p>
      </div>
      {!busy?<Button type="button" variant="secondary" className="shrink-0" onClick={()=>void change()}>{settingsT(state.installed?'settings.terminal.remove':'settings.terminal.add')}</Button>:null}
    </div>
  </section>
}
