"use client"

import { vercelActionReply } from "../../../../lib/generated/contracts/vercel-action-view.ts"
import { useCallback, useEffect, useRef, useState } from "react"
import { CODEVALANCHE_SETTINGS_ERROR_CODE, CodevalancheSettingsError, isCodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime.ts"
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_LABEL_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS } from "@/lib/ui/settings-layout-styles.ts"
import { InlineError } from "@/components/ui/screen-states"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

import { matchesVercelRequest, readVercelSettings, sameVercelLink, type VercelLink, type VercelReview, type VercelSettingsState } from "./vercelReconnect.ts"
import { vercelReconnectCopy } from "@/lib/localization/codevalancheVercelReconnectCopy.ts"
export type { VercelSettingsState } from "./vercelReconnect.ts"
function VercelServiceRow({ state, busy, onOpen, onRetry, mismatch }: {
  mismatch:boolean
  state: VercelSettingsState | null
  busy: boolean
  onOpen: () => void
  onRetry?: () => void
}) {
  useCodevalancheLocalization()
  const status = busy || !state ? t("settings.plugins.loading")
    : mismatch ? null
    : state.authenticated && state.link ? t("settings.vercel.connectedProject", { scope: state.link.scope, project: state.link.project })
    : state.authenticated ? t("settings.vercel.connected")
    : !state.installed ? null
    : !state.encryptionAvailable ? t("settings.vercel.storage")
    : t("settings.vercel.unconnected")
  const action = !state || busy ? null
    : !state.installed ? t("settings.vercel.install")
    : !state.encryptionAvailable ? null
    : t(state.authenticated ? "settings.vercel.manage" : "settings.vercel.connect")
  return <section data-testid="vercel-settings">
    <div className={SETTINGS_CARD_CLASS}><div className="flex flex-wrap items-center gap-4 p-4">
      <div className="min-w-0 flex-1">
        <p className={SETTINGS_ROW_LABEL_CLASS}>{t("settings.vercel.serviceName")}</p>
        <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("settings.vercel.vercelBenefit")}</p>
      </div>
      {onRetry ? (
        <Button size="sm" variant="outline" data-testid="vercel-retry" onClick={onRetry}>{t("common.refresh")}</Button>
      ) : (
        <>
          {status ? <span role="status" className="text-xs text-[var(--cv-fg-secondary)]">{status}</span> : null}
          {action ? <Button size="sm" variant="outline" onClick={onOpen}>{action}</Button> : null}
        </>
      )}
    </div></div>
  </section>
}
const fetchVercel = (url:string,init?:RequestInit) => requestCodevalancheRoute(url,init)
type Props = {workspaceId:string|null;fetchImpl?:typeof fetchVercel;reconnect?:VercelReview}
export function CodevalancheVercelSettings(props:Props) {
  return <VercelSettings key={props.workspaceId} {...props}/>
}
function VercelSettings({workspaceId,fetchImpl=fetchVercel,reconnect}:Props) {
  const {resolution}=useCodevalancheLocalization()
  const [mismatch,setMismatch]=useState(false)
  const [state,setState]=useState<VercelSettingsState|null>(null),[open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState<false|"settings.vercel.errorTitle"|"settings.vercel.storageFailed">(false)
  const [hasToken,setHasToken]=useState(false)
  const [scope,setScope]=useState(""),[project,setProject]=useState(""),[create,setCreate]=useState(false)
  const token=useRef<HTMLInputElement>(null), pending=useRef<AbortController|null>(null), generation=useRef(0)
  // A replaced request can unmount the field without going through close().
  const attachToken=useCallback((input:HTMLInputElement|null)=>{
    if(token.current)token.current.value=""
    token.current=input
  },[])
  const load=useCallback(async (selectedScope?:string, expected?:VercelLink) => {
    const version=++generation.current
    const controller=new AbortController();pending.current?.abort();pending.current=controller
    setBusy(true);setError(false)
    try {
      const read=(scope?:string)=>readVercelSettings(fetchImpl,controller.signal,workspaceId,scope)
      const data=await read(selectedScope)
      // Authentication is shared. Only a scoped project list proves the linked
      // destination is available to this account. Never change the link here.
      const link=expected ?? data.link
      let invalid=!!expected && (!data.authenticated || !sameVercelLink(data.link,expected))
      if(!invalid && link && data.authenticated && !selectedScope) {
        const verified=data.scopes.includes(link.scope) ? await read(link.scope) : null
        invalid=!verified || !verified.authenticated || !verified.installed || !verified.encryptionAvailable
          || !sameVercelLink(verified.link,link) || !verified.scopes.includes(link.scope) || !verified.projects.includes(link.project)
      }
      if(version===generation.current) {
        setState(data)
        if(!selectedScope)setMismatch(invalid)
      }
    } catch {if(version===generation.current && !controller.signal.aborted)setError("settings.vercel.errorTitle")}
    finally {if(version===generation.current)setBusy(false)}
  },[workspaceId,fetchImpl])
  useEffect(()=>{setState(null);setScope("");setProject("");setHasToken(false);setCreate(false);setOpen(false);void load();return()=>{generation.current++;pending.current?.abort()}},[load])
  const wrongTarget=!!reconnect && !!state && (!workspaceId || !matchesVercelRequest(state.link,reconnect))
  const verified=!!state?.authenticated && state.installed && state.encryptionAvailable && !wrongTarget && !mismatch && !busy && !error
  const close=()=>{
    pending.current?.abort()
    generation.current++
    if(token.current)token.current.value=""
    setHasToken(false)
    if(reconnect)return reconnect.close(verified)
    setBusy(false);setOpen(false);setScope("");setProject("");setCreate(false)
    void load()
  }
  const act=async (body:Record<string,unknown>)=>{
    if(busy)return
    const version=++generation.current,controller=new AbortController();pending.current?.abort();pending.current=controller
    setBusy(true);setError(false)
    try {
      const expected=body.action==="connect" ? state?.link : null
      if(body.action==="connect" && workspaceId){
        const fresh=await readVercelSettings(fetchImpl,controller.signal,workspaceId)
        if(version!==generation.current)return
        const unchanged=expected ? sameVercelLink(fresh.link,expected) : fresh.link===null
        if(!fresh.installed || !fresh.encryptionAvailable || fresh.authenticated || !unchanged){
          setMismatch(true)
          return
        }
      }
      // Only an unbound setup can use the original identity-only write.
      const payload=expected ? {action:"reconnect",workspaceId,revision:expected.revision,token:body.token} : body
      const response=await fetchImpl(codevalancheRoutePath("/api/codevalanche-desktop/vercel"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload),signal:controller.signal})
      const {data:result}=vercelActionReply.safeParse(await response.json())
      if(!response.ok || result?.ok!==true){
        // Secure storage refusing the token (`secret_custody_unavailable`) has its own sentence; any other refusal stays general.
        // A body that is not JSON rejects here and reaches the catch below, which says the general sentence.
        const code=result?.error
        throw new CodevalancheSettingsError(code==="secret_custody_unavailable"?CODEVALANCHE_SETTINGS_ERROR_CODE.secretCustodyUnavailable:CODEVALANCHE_SETTINGS_ERROR_CODE.vercelActionFailed,code==="secret_custody_unavailable"?"settings.vercel.storageFailed":"settings.vercel.errorTitle")
      }
      if(version!==generation.current)return
      if(body.action === "link" || body.action === "disconnect")setOpen(false)
      if(body.action==="disconnect" || body.action==="connect"){
        setScope("");setProject("");setCreate(false)
        await load(undefined,expected ?? undefined)
      }else await load()
    }catch(failure){if(version===generation.current && !controller.signal.aborted)setError(isCodevalancheSettingsError(failure,CODEVALANCHE_SETTINGS_ERROR_CODE.secretCustodyUnavailable)?"settings.vercel.storageFailed":"settings.vercel.errorTitle")}finally{if(version===generation.current)setBusy(false)}
  }
  const valid=/^[a-z0-9][a-z0-9._-]{0,99}$/u.test(project) && !!scope && (create || !!state?.projects.includes(project))
  const tokenForm=<>
      <label className="grid gap-2">{t("settings.vercel.tokenLabel")}<Input ref={attachToken} type="password" autoComplete="off" spellCheck={false} onChange={event=>setHasToken(event.target.value.trim().length >= 8)}/></label>
      {state?.installed && state.encryptionAvailable && !state.authenticated && hasToken && !busy ? <Button onClick={()=>{
        const value=(token.current?.value ?? "").trim()
        if(token.current)token.current.value=""
        setHasToken(false)
        if(value.length>=8)void act({action:"connect",token:value})
      }}>{t("settings.vercel.save")}</Button> : null}
    </>
  const problem=wrongTarget || mismatch || !!error
  if(reconnect)return <Dialog open onOpenChange={value=>{if(!value)close()}}><DialogContent>
    <DialogHeader>
      <DialogTitle>{t("settings.vercel.serviceName")} · <bdi>{reconnect.target}</bdi></DialogTitle>
      <DialogDescription>{vercelReconnectCopy(resolution.resolvedLocale)}</DialogDescription>
    </DialogHeader>
    {busy || (!state && !error) ? <p role="status">{t("settings.plugins.loading")}</p>
      : problem || !state?.installed ? <InlineError>{t(error || "settings.vercel.errorTitle")}</InlineError>
      : !state.encryptionAvailable ? <InlineError>{t("settings.vercel.storage")}</InlineError>
      : verified ? <p role="status">{t("settings.vercel.connected")}</p> : tokenForm}
    <Button variant="outline" onClick={close}>{t(verified ? "settings.aiConnections.close" : "settings.vercel.cancel")}</Button>
  </DialogContent></Dialog>
  return <>
    <VercelServiceRow state={state} busy={busy} mismatch={mismatch} onRetry={error && !open && !busy ? ()=>void load() : undefined} onOpen={()=>{setOpen(true);setError(false)}}/>
    {problem && !open ? <InlineError>{t(error || "settings.vercel.errorTitle")}</InlineError> : null}
    <Dialog open={open} onOpenChange={value=>value ? setOpen(true) : close()}><DialogContent>
      <DialogHeader>
        <DialogTitle>{!state?.installed ? t("settings.vercel.serviceName") + " · " + t("settings.vercel.install")
          : t(state.authenticated ? "settings.vercel.scopeTitle" : "settings.vercel.tokenTitle")}</DialogTitle>
        <DialogDescription>{state?.link && !state.authenticated ? vercelReconnectCopy(resolution.resolvedLocale) : t(!state?.installed ? "settings.vercel.vercelBenefit"
          : state.authenticated ? "settings.vercel.scopeBody" : "settings.vercel.tokenBody")}</DialogDescription>
      </DialogHeader>
      {!state?.installed ? <><pre dir="ltr" className="select-text overflow-x-auto rounded-[var(--cv-radius-panel)] bg-[var(--cv-surface-raised)] p-3 text-left">{t("settings.vercel.installCommand")}</pre>{!busy ? <Button onClick={()=>void load()}>{t("common.refresh")}</Button> : null}</> : !state.encryptionAvailable ? <p>{t("settings.vercel.storage")}</p> : state.authenticated ? <>
        <label className="grid gap-2">{t("settings.vercel.scope")}<Select value={scope} onValueChange={value=>{setScope(value);setProject("");setState(current=>current ? {...current,projects:[]} : current);void load(value)}}><SelectTrigger aria-label={t("settings.vercel.scope")}><SelectValue placeholder={t("settings.vercel.choose")}/></SelectTrigger><SelectContent>{state.scopes.map(name=><SelectItem key={name} value={name}>{name}</SelectItem>)}</SelectContent></Select></label>
        {scope && !busy ? <label className="grid gap-2">{t("settings.vercel.project")}{create ? <Input value={project} onChange={event=>setProject(event.target.value)} aria-label={t("settings.vercel.newProject")}/> : <Select value={project} onValueChange={setProject}><SelectTrigger aria-label={t("settings.vercel.project")}><SelectValue placeholder={t("settings.vercel.choose")}/></SelectTrigger><SelectContent>{state.projects.map(name=><SelectItem key={name} value={name}>{name}</SelectItem>)}</SelectContent></Select>}</label> : null}
        {scope && !busy ? <Button variant="outline" onClick={()=>{setCreate(value=>!value);setProject("")}}>{t(create ? "settings.vercel.back" : "settings.vercel.newProject")}</Button> : null}
        <div className="flex flex-wrap gap-2">{valid && workspaceId && !busy ? <Button onClick={()=>void act({action:"link",workspaceId,scope,project,create})}>{t("settings.vercel.save")}</Button> : null}{!busy ? <Button variant="outline" onClick={()=>void act({action:"disconnect"})}>{t("settings.vercel.disconnect")}</Button> : null}</div>
      </> : !busy && !mismatch ? tokenForm : null}
      {problem ? <InlineError>{t(error || "settings.vercel.errorTitle")}</InlineError> : null}
      {busy ? <p role="status">{t("settings.plugins.loading")}</p> : null}
      <Button variant="outline" onClick={close}>{t("settings.vercel.cancel")}</Button>
    </DialogContent></Dialog>
  </>
}
