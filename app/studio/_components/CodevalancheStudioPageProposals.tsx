// An agent's revision as separate proposals (Pages wave 2): each change since the version before is
// accepted or refused on its own; "Keep my choices" saves one version by the person with the refused
// changes put back. Nothing is written until the person presses it.
"use client"
import { useEffect, useMemo, useRef, useState } from "react"
import { Check, X } from "@/components/ui/icons"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { applyCodevalanchePageProposals, type PageProposal } from "@/lib/desktop/codevalanchePageProposals.ts"
import { comparePageSources } from "@/lib/desktop/codevalanchePageProposalTask.ts"
import { isCodevalanchePageSource } from "@/lib/desktop/codevalancheDesktopPageFrame"
import { newPageRequestId } from "@/lib/desktop/codevalanchePageRequestId.ts"
import { readPageEditReceipt } from "../../../lib/generated/contracts/workspace-routes/page-edit-replies.ts"
import { pageFailureKey, pageResult } from "./codevalancheStudioPageFailures.ts"
import { postStudioPage, readStudioPage } from "./codevalancheStudioPageRequests.ts"
import { readPageDocument, type PageDocument } from "./codevalancheStudioPublishedPages.ts"

type Choice = "accepted" | "refused"

/** The proposals between `base` and the document on screen; null while they are read or when there are none to show. */
export function usePageProposals(workspaceId: string, doc: PageDocument, base: number | null) {
  const [found, setFound] = useState<{ key: string; previous: string; proposals: PageProposal[] } | null>(null)
  const key = JSON.stringify([workspaceId, doc.pageId, doc.version, base])
  useEffect(() => {
    if (base === null) return
    const controller = new AbortController()
    const query = new URLSearchParams({ expectedWorkspaceId: workspaceId, pageId: doc.pageId, version: String(base) })
    readStudioPage(workspaceId, query, controller.signal).then(pageResult).then(async raw => {
      const previous = readPageDocument(raw, workspaceId, doc.pageId, base)
      const proposals = previous && await comparePageSources(previous.source, doc.source, controller.signal)
      if (!controller.signal.aborted && previous && proposals) setFound({ key, previous: previous.source, proposals })
    }).catch(() => { /* No proposals: the version comparison still works. */ })
    return () => controller.abort()
  }, [workspaceId, doc.pageId, doc.source, base, key])
  return found?.key === key && found.proposals.length ? found : null
}

export function CodevalancheStudioPageProposals({ workspaceId, doc, previous, proposals, onSaved, onClose }: {
  workspaceId: string; doc: PageDocument; previous: string; proposals: PageProposal[]
  onSaved: (version: number) => void; onClose: () => void
}) {
  const [choices, setChoices] = useState<Record<string, Choice>>({})
  const [state, setState] = useState<"idle" | "saving" | { failure: ReturnType<typeof pageFailureKey> }>("idle")
  const request = useRef<{ source: string; id: string } | null>(null)
  const refused = useMemo(() => new Set(proposals.filter(p => choices[p.id] === "refused").map(p => p.id)), [proposals, choices])
  const answered = proposals.filter(p => choices[p.id]).length
  const set = (id: string, choice: Choice) => setChoices(all => {
    const { [id]: current, ...rest } = all
    return current === choice ? rest : { ...rest, [id]: choice }
  })
  const setAll = (choice: Choice) => setChoices(Object.fromEntries(proposals.map(p => [p.id, choice])))

  async function keep() {
    if (state === "saving") return
    if (!refused.size) { onClose(); return }
    setState("saving")
    try {
      const source = applyCodevalanchePageProposals(previous, doc.source, proposals, refused)
      if (!isCodevalanchePageSource(source)) throw Error()
      // One press is one version: a second press while it runs reuses the same request.
      if (request.current?.source !== source) request.current = { source, id: newPageRequestId() }
      const response = await postStudioPage({ action: "editPageVersion", expectedWorkspaceId: workspaceId, pageId: doc.pageId,
        version: doc.version, requestId: request.current.id, source }, { timeoutMs: 45_000 })
      const receipt = readPageEditReceipt(await pageResult(response, "editPageVersion"), workspaceId, doc.pageId, doc.version)
      if (!receipt) throw Error()
      setState("idle")
      onSaved(receipt.version)
    } catch (cause) { setState({ failure: pageFailureKey(cause, "studio.artifacts.saveFailure") }) }
  }

  const label = (p: PageProposal) => t(p.kind === "added" ? "studio.artifacts.proposalAdded" : p.kind === "removed" ? "studio.artifacts.proposalRemoved" : "studio.artifacts.proposalChanged")
  return <section data-testid="page-proposals" aria-label={t("studio.artifacts.proposals", { count: proposals.length })}
    className="cv-page-proposals flex max-h-[45%] min-h-0 shrink-0 flex-col border-b border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] text-platform-caption">
    <div className="flex flex-wrap items-center gap-1 px-3 py-1.5">
      <span className="me-auto font-semibold">{t("studio.artifacts.proposals", { count: proposals.length })}</span>
      <Button size="sm" variant="ghost" onClick={() => setAll("accepted")}>{t("studio.artifacts.proposalsAcceptAll")}</Button>
      <Button size="sm" variant="ghost" onClick={() => setAll("refused")}>{t("studio.artifacts.proposalsRefuseAll")}</Button>
      <Button size="icon" variant="ghost" aria-label={t("studio.core.close")} title={t("studio.core.close")} onClick={onClose}><X /></Button>
    </div>
    <ol className="min-h-0 overflow-auto px-2 pb-2">
      {proposals.map((p, index) => {
        const choice = choices[p.id]
        return <li key={p.id} data-testid="page-proposal" data-choice={choice ?? "open"}
          className="ui-hover-surface flex items-start gap-2 rounded-cv-panel px-2 py-1.5 data-[choice=refused]:opacity-60">
          <span className="mt-0.5 w-5 shrink-0 font-semibold tabular-nums text-[var(--ui-brand-accent)]">{index + 1}</span>
          <div className="min-w-0 flex-1">
            <span className="text-[var(--ui-text-muted)]">{label(p)}</span>
            {p.before && <p className="truncate text-[var(--ui-danger)] line-through" title={p.before}>{p.before}</p>}
            {p.after && <p className="truncate text-[var(--ui-success)]" title={p.after}>{p.after}</p>}
          </div>
          <Button size="icon" variant="ghost" aria-pressed={choice === "accepted"} aria-label={t("studio.artifacts.proposalAccept")} title={t("studio.artifacts.proposalAccept")}
            className="aria-pressed:bg-[var(--ui-bg-muted)] aria-pressed:text-[var(--ui-success)]" onClick={() => set(p.id, "accepted")}><Check /></Button>
          <Button size="icon" variant="ghost" aria-pressed={choice === "refused"} aria-label={t("studio.artifacts.proposalRefuse")} title={t("studio.artifacts.proposalRefuse")}
            className="aria-pressed:bg-[var(--ui-bg-muted)] aria-pressed:text-[var(--ui-danger)]" onClick={() => set(p.id, "refused")}><X /></Button>
        </li>
      })}
    </ol>
    {typeof state === "object" && <Banner tone="danger">{t(state.failure)}</Banner>}
    {answered > 0 && <div className="flex items-center justify-end gap-2 border-t border-[var(--ui-border-subtle)] px-3 py-1.5">
      {state === "saving" ? <span role="status">{t("studio.artifacts.loading")}</span> :
        <Button size="sm" data-testid="page-proposals-keep" onClick={() => void keep()}>{t("studio.artifacts.proposalsKeep")}</Button>}
    </div>}
  </section>
}
