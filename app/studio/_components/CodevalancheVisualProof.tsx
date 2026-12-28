"use client"

import { useEffect, useState } from "react"
import { Trash2 } from "@/components/ui/icons"
import { StudioActionError } from "./StudioActionError"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Dialog, DialogContent, DialogTitle, DialogHeader } from "@/components/ui/dialog"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { TimelineSurface, IconButton } from "./CodevalancheResponseTimelinePrimitives"
import { deleteVisualProof, readVisualProof, setVisualProofEnabled, visualProofEnabled, visualProofKey, VISUAL_PROOF_CHANGED, type VisualProofRecord } from "./codevalancheVisualProofStore.ts"
import { readProofDetection } from "../../../lib/codevalanche/workspace/previewDataReplies.ts"
import { visualProofReadRequest } from "./codevalancheVisualProofClient.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"

export function CodevalancheVisualProofOption({ workspaceId }: { workspaceId: string }) {
  const [web, setWeb] = useState(false)
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setWeb(false)
    const agent = (window as Window & { codevalancheDesktop?: { userBrowser?: { agent?: (request: { action: "list"; workspaceId: string }) => Promise<{ ok: boolean; result?: { screenshotSupported?: boolean } }> } } }).codevalancheDesktop?.userBrowser?.agent
    const { path, method } = visualProofReadRequest(workspaceId)
    void Promise.all([
      requestCodevalancheRoute(path, { method, cache: "no-store", signal: controller.signal }).then(async response => response.ok ? readProofDetection(await response.json()) : null),
      agent?.({ action: "list", workspaceId }) ?? Promise.resolve(null),
    ]).then(([result, browser]) => { if (!controller.signal.aborted) { setWeb(result?.web === true && browser?.ok === true && browser.result?.screenshotSupported === true); setEnabled(visualProofEnabled(workspaceId)) } })
      .catch(() => undefined)
    const changed = () => setEnabled(visualProofEnabled(workspaceId))
    window.addEventListener(VISUAL_PROOF_CHANGED, changed)
    return () => { controller.abort(); window.removeEventListener(VISUAL_PROOF_CHANGED, changed) }
  }, [workspaceId])
  if (!web || typeof (window as Window & { codevalancheDesktop?: { userBrowser?: { agent?: unknown } } }).codevalancheDesktop?.userBrowser?.agent !== "function") return null
  return <label className="flex min-w-0 items-center justify-between gap-3 py-2 text-platform-caption text-[var(--cv-fg-secondary)]">
    <span>{studioT("studio.visualProof.option")}</span>
    <Switch checked={enabled} onCheckedChange={checked => setVisualProofEnabled(workspaceId, checked)} aria-label={studioT("studio.visualProof.option")} />
  </label>
}

export function CodevalancheVisualProofCard(input: { workspaceId: string; conversationId: string; runId: string }) {
  const key = visualProofKey(input.workspaceId, input.conversationId, input.runId)
  return <VisualProof key={key} proofKey={key} />
}

function VisualProof({ proofKey: key }: { proofKey: string }) {
  const [proof, setProof] = useState<VisualProofRecord | null>(null)
  const [previous, setPrevious] = useState<VisualProofRecord | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [deletion, setDeletion] = useState<"idle" | "pending" | "failed" | "retrying">("idle")
  useEffect(() => {
    let cancelled = false, order = 0
    setProof(null); setPrevious(null); setExpanded(false)
    const read = async () => {
      const ticket = ++order
      try {
        const current = await readVisualProof(key)
        const before = current?.previousKey ? await readVisualProof(current.previousKey) : null
        if (cancelled || ticket !== order) return
        setProof(current && current.status !== "deleted" ? current : null)
        setPrevious(before?.status === "captured" ? before : null)
      } catch (error) {
        // No readable evidence, no card.
        globalThis.console?.warn("Codevalanche visual proof was not read", error)
      }
    }
    void read()
    window.addEventListener(VISUAL_PROOF_CHANGED, read)
    return () => { cancelled = true; window.removeEventListener(VISUAL_PROOF_CHANGED, read) }
  }, [key])
  if (!proof || proof.key !== key) return null
  if (proof.status === "unavailable") return <p role="status" className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.visualProof.unavailable")}</p>
  const images = [...(previous?.dataBase64 ? [{ record: previous, label: studioT("studio.visualProof.before") }] : []), { record: proof, label: studioT("studio.visualProof.after") }]
  return <div className="my-2 max-w-full" data-testid="visual-proof-card">
    <TimelineSurface tone="neutral" align="center">
      <Button variant="unstyled" size="unstyled" type="button" onClick={() => setExpanded(true)}
        className="flex min-w-0 items-center gap-2 text-platform-caption text-[var(--cv-fg)]" aria-label={studioT("studio.visualProof.title")}>
        {images.map(({ record, label }) => <span key={record.key} className="shrink-0">
          <img src={`data:image/png;base64,${record.dataBase64}`} alt={label} className="h-10 w-16 rounded-[var(--cv-radius-control)] object-cover" />
          {previous ? <span className="block text-platform-caption text-[var(--cv-fg-muted)]">{label}</span> : null}
        </span>)}
        <span className="truncate">{studioT("studio.visualProof.title")}</span>
      </Button>
      {deletion === "idle" || deletion === "failed" ? <IconButton label={studioT("studio.visualProof.delete")} onClick={() => {
        setDeletion(deletion === "failed" ? "retrying" : "pending")
        void deleteVisualProof(proof, previous?.dataBase64 ? previous : null)
          .then(() => { setProof(current => current?.key === key ? null : current) })
          .catch(() => setDeletion("failed"))
      }}><Trash2 className="size-[var(--cv-icon)]" /></IconButton> : null}
      {deletion === "failed" || deletion === "retrying" ? (
        <StudioActionError message={studioT("studio.visualProof.deleteFailed")}
          onDismiss={() => setDeletion(deletion === "retrying" ? "pending" : "idle")} />
      ) : null}
    </TimelineSurface>
    <Dialog open={expanded} onOpenChange={setExpanded}>
      <DialogContent className="max-w-4xl" aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{studioT("studio.visualProof.title")}</DialogTitle></DialogHeader>
        <div className="flex min-w-0 gap-3 overflow-auto">
          {images.map(({ record, label }) => <figure key={record.key} className="min-w-0 flex-1">
            <figcaption className="mb-2 text-platform-caption">{label}</figcaption>
            <img src={`data:image/png;base64,${record.dataBase64}`} alt={label} className="h-auto w-full rounded-[var(--cv-radius-control)]" />
          </figure>)}
        </div>
      </DialogContent>
    </Dialog>
  </div>
}
