"use client"

import { useCallback, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react"
import { createPortal } from "react-dom"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { RecordApp } from "./video/RecordApp.tsx"
import { browserPaneRecords } from "./video/recordingOffer.ts"
import { recordWords } from "./video/recordWords.ts"
import { registerStudioMixProtection } from "./codevalancheStudioMixProtection.ts"
import "./codevalancheStudioBrowserRecording.css"

const VideoEditor = lazy(() => import("./video/Editor"))

// Hold the recording across Stop, including the first load of the editor.
// The editor takes over with its own live source and unsaved-edit readers.
function PendingRecording({ warning }: { warning: string }) {
  useLayoutEffect(() => {
    const unregister = registerStudioMixProtection(() => warning, () => {
      document.querySelector<HTMLElement>(".cv-browser-record [data-testid=record-stop]")?.focus()
      return true
    })
    const protect = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener("beforeunload", protect)
    return () => { unregister(); window.removeEventListener("beforeunload", protect) }
  }, [warning])
  return null
}

type Recording = NonNullable<ComponentProps<typeof VideoEditor>["initialRecording"]>
type BrowserRecordingProps = {
  scope: string
  project?: string
  modelChoice?: ComponentProps<typeof VideoEditor>["modelChoice"]
  hidden?: boolean
  onKeep?: (keep: boolean) => void
  onEditing: (open: boolean) => void
  onClose: () => void
}

/** Mounted from "Record my app" until the recording is cancelled or its editor is closed. */
export default function BrowserRecording({ scope, project, hidden, onKeep, onEditing, onClose, modelChoice }: BrowserRecordingProps) {
  const { translator, t } = useCodevalancheStudioLocalization()
  const translate = recordWords(translator.locale)
  const [session, setSession] = useState<"idle" | "recording">("idle")
  const active = session === "recording"
  const setActive = useCallback((on: boolean) => setSession(on ? "recording" : "idle"), [])
  const [outcome, setOutcome] = useState<"clear" | "failed">("clear")
  const failed = outcome === "failed"
  const [take, setTake] = useState<Recording | null>(null)
  const slot = useRef<HTMLDivElement>(null)
  const [host] = useState(() => typeof document === "undefined" ? null : document.createElement("div"))
  const floating = hidden === true && (active || failed)
  const keep = active || take !== null || floating
  useEffect(() => {
    if (!hidden || active) setOutcome("clear")
  }, [hidden, active, failed])

  // Keep the portal destination stable. Changing it would unmount RecordApp
  // and stop the capture when a different pane was maximized or this one closed.
  useLayoutEffect(() => {
    if (!host) return
    const target = floating ? document.body : slot.current
    target?.appendChild(host)
    return () => host.remove()
  }, [floating, host, take])
  useLayoutEffect(() => {
    if (!keep) return
    onKeep?.(true)
    return () => onKeep?.(false)
  }, [keep, onKeep])

  // The editor is a portal. Let the existing native-surface observer move
  // the child browser window out of its way, including during lazy loading.
  useEffect(() => {
    if (!take) return
    onEditing(true)
    return () => onEditing(false)
  }, [take, onEditing])

  if (!host || !browserPaneRecords()) return null
  if (take) return <Suspense fallback={<><PendingRecording warning={t("studio.mix.editor.discardRecording")} /><span role="status">{translate("processing")}</span></>}>
    <VideoEditor locale={translator.locale} scope={scope} modelChoice={modelChoice} initialRecording={take} onClose={() => setTake(null)} />
  </Suspense>

  const discardTake = translate("recording") + "\n" + t("studio.mix.editor.discardEdits")
  return <div ref={slot} className="shrink-0">
    {active && <PendingRecording warning={discardTake} />}
    {createPortal(<div className="cv-browser-record" data-testid="browser-record-app" data-floating={floating}>
      <RecordApp translate={translate} webcamLabel={t("studio.mix.editor.webcam")} onActive={setActive} onFailure={() => setOutcome("failed")} close={onClose}
        discard={{ question: discardTake, action: t("studio.git.discard") }}
        onReady={(file, microphone, clicks) =>
          setTake({ file, microphone, clicks, title: project?.trim() || translate("record") })} />
    </div>, host)}
  </div>
}
