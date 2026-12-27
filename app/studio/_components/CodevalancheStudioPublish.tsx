"use client"
import { readPublishStatus, readPublishAction, type PublishPlan } from "../../../lib/codevalanche/workspace/publishResults.ts"
import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { CODEVALANCHE_WORKSPACE_AUTHORITY_FIELD } from "@/lib/codevalanche/workspace/codevalancheWorkspaceRequestAuthority.ts"
import { PublishRows, type PublishSnapshot } from "./CodevalancheStudioPublishRows"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

type PublishForm = { phase: "closed" | "editing" } | { phase: "confirming"; plan: PublishPlan }
export function CodevalancheStudioPublish({ workspaceId }: { workspaceId: string | null }) {
  if (!workspaceId) return null
  return <PublishWorkspace key={workspaceId} workspaceId={workspaceId} />
}
function PublishWorkspace({ workspaceId }: { workspaceId: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const [state, setState] = useState<PublishSnapshot | null>(null)
  const [form, setForm] = useState<PublishForm>({ phase: "closed" })
  const [name, setName] = useState("")
  const [visibility, setVisibility] = useState<"public" | "private">("public")
  const plan = form.phase === "confirming" ? form.plan : null
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)
  const inFlight = useRef(false)
  const endpoint = `${codevalancheRoutePath("/api/codevalanche/workspaces/:param/publish", workspaceId)}?${CODEVALANCHE_WORKSPACE_AUTHORITY_FIELD}=${encodeURIComponent(workspaceId)}`
  function clearConfirmation() {
    setForm(previous => previous.phase === "confirming" ? { phase: "editing" } : previous)
  }
  async function request(body?: Record<string, unknown>) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    try {
      const response = await requestCodevalancheRoute(endpoint, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" })
      const raw: unknown = await response.json()
      const result = body ? readPublishAction(raw, response, body.action === "prepare") : readPublishStatus(raw, response)
      if (!alive.current) return
      if (!result.ok) { setState(previous => ({ ...previous, code: result.code ?? "failed", findings: result.findings })); clearConfirmation(); return }
      if (result.workspaceId !== workspaceId) return
      if ("plan" in result && result.plan) setForm({ phase: "confirming", plan: result.plan })
      else {
        const view = result.value
        if (!view) return
        setState(view)
        if (body || view.available === false || view.pending || !!view.published !== !!state?.published) setForm({ phase: "closed" })
        else clearConfirmation()
      }
    } catch { if (alive.current) { setState(previous => ({ ...previous, code: "failed" })); clearConfirmation() } }
    finally { inFlight.current = false; if (alive.current) setBusy(false) }
  }
  useEffect(() => {
    alive.current = true
    void request()
    return () => { alive.current = false }
    // Each workspace mounts its own request owner.
  }, [])
  useEffect(() => {
    if (!state?.pending || busy || state.code) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      clearTimeout(timer)
      if (document.visibilityState === "visible") timer = setTimeout(() => void request(), 5000)
    }
    schedule()
    document.addEventListener("visibilitychange", schedule)
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", schedule) }
  }, [state, busy])
  if (!state || (state.available === false && !state.code)) return null
  const row = "flex min-h-[var(--cv-control-lg)] flex-wrap items-center gap-3 border-b border-[var(--cv-border-subtle)] px-3 py-2 text-sm text-[var(--cv-fg)]"
  return <section aria-label={t("studio.publish.start")} className="shrink-0 bg-[var(--cv-surface)]">
    <PublishRows state={state} busy={busy} allowStart={form.phase === "closed"} onStart={() => { setForm({ phase: "editing" }); setName(state.repo?.split("/")[1] ?? "") }} onCheck={() => void request()} />
    {form.phase === "editing" && !busy ? <>
      {!state.published ? <>
        <label className={row}><span>{t("studio.publish.repoName")}</span><Input dir="ltr" className="w-64" maxLength={100} value={name} onChange={event => setName(event.target.value)} /></label>
        <div className={row}><SegmentedControl ariaLabel={t("studio.publish.visibility")} value={visibility} onValueChange={value => setVisibility(value as "public" | "private")} options={[{ value: "public", label: t("studio.publish.public") }, { value: "private", label: t("studio.publish.private") }]} /></div>
      </> : null}
      <div className={row}>{/^(?![-.])[A-Za-z0-9_.-]{1,100}$/.test(name) ? <Button size="sm" onClick={() => void request({ action: "prepare", name, visibility })}>{t("studio.publish.review")}</Button> : null}<Button size="sm" variant="ghost" onClick={() => setForm({ phase: "closed" })}>{t("studio.core.cancel")}</Button></div>
    </> : null}
    {plan && !busy ? <>
      <div className={row}><span>{t("studio.publish.confirmDestination")}</span><bdi>{plan.repo}</bdi><strong>{t(plan.visibility === "private" ? "studio.publish.private" : "studio.publish.public")}</strong></div>
      <div className={row}>{t("studio.publish.warning")}</div>
      {plan.build ? <div className={row}><span>{t("studio.publish.build")}</span><code dir="ltr">{plan.build}</code></div> : null}
      <div className={row}><Button size="sm" onClick={() => void request({ action: "publish", token: plan.token, repo: plan.repo, visibility: plan.visibility, confirmed: true })}>{t("studio.publish.confirm")}</Button><Button size="sm" variant="ghost" onClick={() => setForm({ phase: "closed" })}>{t("studio.core.cancel")}</Button></div>
    </> : null}
  </section>
}
