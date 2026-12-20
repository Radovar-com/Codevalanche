"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { Camera, RotateCw, SunMoon } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { StatusPill } from "@/components/ui/status"
import { BlankSlate } from "@/components/ui/blank-slate"
import { Banner } from "@/components/ui/banner"
import { LoadingState } from "@/components/ui/screen-states"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { IOS_DEVICE_PROFILES, iosDeviceProfile } from "@/lib/codevalanche/workspace/workspaceIosDeviceProfiles.ts"
import { CodevalancheStudioPaneHeader, CodevalancheStudioPaneTitle } from "./CodevalancheStudioPaneChrome"
import { useCodevalancheIosPreview } from "./useCodevalancheIosPreview"
import { AgentWorkingMark } from "./AgentWorkingMark"
import { Spinner } from "@/app/_components/Spinner"

export function CodevalancheStudioIosDevicePane(input: { workspaceId: string; running: boolean; hidden?: boolean; controls?: ReactNode }) {
  const { frame, failed, loading, actionFailed, send } = useCodevalancheIosPreview(input.workspaceId, input.running && !input.hidden)
  const [text, setText] = useState("")
  useEffect(() => setText(""), [input.workspaceId])
  const stage = useRef<HTMLDivElement>(null)
  const [available, setAvailable] = useState({ width: 400, height: 650 })
  useEffect(() => {
    const element = stage.current
    if (!element || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => setAvailable({ width: element.clientWidth - 40, height: element.clientHeight - 40 }))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const scale = frame ? Math.max(0.05, Math.min(1, available.width / frame.width, available.height / frame.height)) : 1
  const landscape = frame?.selection.orientation === "landscape"
  const profile = frame ? iosDeviceProfile(frame.selection.model) : null
  function capture() {
    if (!frame) return
    const link = document.createElement("a")
    link.href = frame.image
    link.download = `${frame.selection.model}-${frame.width}x${frame.height}-preview.png`
    link.click()
  }
  const toolClass = "size-[var(--cv-control-md)] shrink-0 rounded-[var(--cv-radius-control)] text-[var(--cv-fg-secondary)] ui-hover-surface"
  return <>
    <CodevalancheStudioPaneHeader controls={input.controls}>
      <CodevalancheStudioPaneTitle>{t("studio.ios.title")}</CodevalancheStudioPaneTitle>
      <StatusPill data-testid="ios-preview-label">{t("studio.ios.preview")}</StatusPill>
      {frame?.agentActive ? <AgentWorkingMark provider={null} fallback={<Spinner className="size-[var(--cv-icon)]" />} /> : null}
    </CodevalancheStudioPaneHeader>
    {frame && !failed ? <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--cv-border-subtle)] p-2">
      <Select value={frame.selection.model} onValueChange={model => void send({ action: "model", model })}>
        <SelectTrigger aria-label={t("studio.ios.model")} className="min-w-0 flex-1"><SelectValue /></SelectTrigger>
        <SelectContent>{IOS_DEVICE_PROFILES.map(p => <SelectItem key={p.id} value={p.id}>{p.name} · {p.width} × {p.height}</SelectItem>)}</SelectContent>
      </Select>
      <Button variant="native" size="unstyled" className={toolClass} aria-label={t("studio.ios.rotate")} title={t("studio.ios.rotate")} onClick={() => void send({ action: "rotate" })}><RotateCw className="mx-auto size-[var(--cv-icon)]" /></Button>
      <Button variant="native" size="unstyled" className={toolClass} aria-label={t("studio.ios.theme")} title={t("studio.ios.theme")} onClick={() => void send({ action: "theme", theme: frame.selection.theme === "light" ? "dark" : "light" })}><SunMoon className="mx-auto size-[var(--cv-icon)]" /></Button>
      <Button variant="native" size="unstyled" className={toolClass} aria-label={t("studio.remaining.takeScreenshot")} title={t("studio.remaining.takeScreenshot")} onClick={capture}><Camera className="mx-auto size-[var(--cv-icon)]" /></Button>
    </div> : null}
    <div ref={stage} className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-[var(--cv-bg)] p-4" data-testid="ios-preview-stage">
      {frame && !failed ? <div style={{ width: frame.width * scale, height: frame.height * scale }} className="relative shrink-0">
        <div className="absolute left-0 top-0 origin-top-left overflow-hidden rounded-[var(--cv-radius-surface)] outline outline-[6px] outline-[var(--cv-border-strong)]" style={{ width: frame.width, height: frame.height, transform: `scale(${scale})`, transformOrigin: "top left" }}>
          <Button variant="native" size="unstyled" className="block h-full w-full" aria-label={t("studio.ios.preview")} onClick={event => {
            if (event.detail === 0) return // Enter/Space carry no point: never a tap at (0,0).
            const rect = event.currentTarget.getBoundingClientRect()
            void send({ action: "tap", x: Math.min(frame.width - 1, Math.max(0, Math.floor((event.clientX - rect.left) * frame.width / rect.width))), y: Math.min(frame.height - 1, Math.max(0, Math.floor((event.clientY - rect.top) * frame.height / rect.height))), observationId: frame.observationId })
          }}>
            <img alt={t("studio.ios.preview")} src={frame.image} className="block h-full w-full" draggable={false} />
          </Button>
          <span aria-hidden="true" className="pointer-events-none absolute rounded-full bg-black" style={landscape ? { left: 10, top: "40%", width: 30, height: profile?.cutout === "notch" ? 150 : 110 } : { left: "36%", top: profile?.cutout === "notch" ? 0 : 10, width: "28%", height: 30 }} />
          <span aria-hidden="true" className="pointer-events-none absolute bottom-2 left-[35%] h-1.5 w-[30%] rounded-full" style={{ background: frame.selection.theme === "dark" ? "white" : "black" }} />
        </div>
      </div> : loading && !failed ? <LoadingState label={t("studio.core.loading")} testId="ios-preview-loading"><span role="status" className="inline-flex items-center gap-2"><Spinner className="size-[var(--cv-icon)]" />{t("studio.core.loading")}</span></LoadingState> : <div role="status">
        <BlankSlate title={t("studio.ios.empty")} description={t("studio.ios.macHelp")} action={input.running ? <Button variant="outline" onClick={() => void send({ action: "screenshot" })}>{t("studio.core.retry")}</Button> : null} />
      </div>}
    </div>
    {frame && !failed && actionFailed ? <Banner tone="warning" role="status" data-testid="ios-preview-action-failed" className="shrink-0">{t("studio.ios.actionFailed")}</Banner> : null}
    {frame && !failed ? <form className="flex shrink-0 gap-2 border-t border-[var(--cv-border-subtle)] p-2" onSubmit={event => { event.preventDefault(); if (text) { void send({ action: "type", text, observationId: frame.observationId }); setText("") } }}>
      <Input aria-label={t("studio.ios.type")} placeholder={t("studio.ios.type")} value={text} onChange={event => setText(event.target.value)} maxLength={8000} />
      {text ? <Button variant="outline" type="submit">{t("studio.ios.send")}</Button> : null}
    </form> : null}
    <p className="shrink-0 border-t border-[var(--cv-border-subtle)] px-3 py-2 text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.ios.disclaimer")}</p>
  </>
}
