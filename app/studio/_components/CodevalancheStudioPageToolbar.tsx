// All actions on exported HTML originate in Studio and refer to the version on screen.
"use client"
import { readPageActionReceipt, readPageRestoreReceipt } from "../../../lib/generated/contracts/workspace-routes/page-edit-replies.ts"
import { pageFailureKey, pageResult } from "./codevalancheStudioPageFailures.ts"
import { postStudioPage } from "./codevalancheStudioPageRequests.ts"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { Check, ChevronDown, CodeXml, Columns2, RotateCcw, X, History, Info, Monitor, Smartphone, Warning, Ellipsis as MoreHorizontal, Link2, LayoutGrid, Plus, Download, FileText, ExternalLink, Copy, Trash2 } from "@/components/ui/icons"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { pageAddress } from "@/lib/codevalanche/workspace/codevalanchePageLink.ts"
import { exportCodevalanchePageHtml, readCodevalanchePageThemes } from "@/lib/desktop/codevalanchePageTheme.ts"
import { artifactAgentLabel } from "./codevalancheStudioArtifactTargets.ts"
import { newPageRequestId } from "@/lib/desktop/codevalanchePageRequestId.ts"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import type { PageDocument } from "./codevalancheStudioPublishedPages.ts"
import { CodevalancheStudioPageComparison } from "./CodevalancheStudioPageComparison"
import { appendPage, newBoard, type StudioBoard } from "./studioBoard.ts"
import { saveBoard } from "./useStudioBoard"
import { useStudioArtifacts } from "./CodevalancheStudioArtifactsContext.tsx"
import { CodevalancheStudioPageProposals, usePageProposals } from "./CodevalancheStudioPageProposals"

export type PageViewMode = "preview" | "mobile" | "source"

export function CodevalancheStudioPageToolbar({ document: doc, mode, setMode, dirty, children, exportMarkdown }: { children?: ReactNode; dirty?: boolean; document: PageDocument; mode: PageViewMode; setMode: (mode: PageViewMode) => void; exportMarkdown?: () => Promise<void> }) {
  const lastViewport = useRef<PageViewMode>("preview")
  const state = useStudioArtifacts()
  const [comparisonVersion, setComparisonVersion] = useState<number | null>(null)
  useEffect(() => { setComparisonVersion(null) }, [doc.pageId, doc.version, dirty])
  const [action, setAction] = useState<"idle" | "saving" | { failure: ReturnType<typeof pageFailureKey> } | "confirm" | "deleting" | { deleteFailed: ReturnType<typeof pageFailureKey> }>("idle")
  useEffect(() => {
    if (action !== "saving") return
    const timer = window.setTimeout(() => setAction("idle"), 6000)
    return () => window.clearTimeout(timer)
  }, [action])
  const deleteFailure = typeof action === "object" && "deleteFailed" in action ? action.deleteFailed : null
  const confirm = action === "confirm" || action === "deleting" || deleteFailure !== null
  // One click is one request: a second click while it runs reuses its id, so the store makes one version.
  const restoring = useRef<{ key: string; id: string } | null>(null)
  // The agent's newest revision reads as proposals against the version just before it.
  const byAgent = doc.versions.find(v => v.version === doc.version)?.by?.kind === "agent"
  const before = Math.max(0, ...doc.versions.filter(v => v.version < doc.version).map(v => v.version))
  const latestKnown = Math.max(state?.selectedPage?.latestVersion ?? 0, doc.latestVersion)
  const proposals = usePageProposals(state?.workspaceId ?? "", doc, state && byAgent && !dirty && before > 0 && doc.version === latestKnown ? before : null)
  const [proposalsShown, setProposalsShown] = useState<number | null>(null)
  useEffect(() => { setProposalsShown(doc.version) }, [doc.pageId, doc.version])
  const showProposals = !!proposals && proposalsShown === doc.version
  if (!state) return null
  const { workspaceId, removePage, setPageVersion } = state
  const current = doc.versions.find(row => row.version === doc.version)
  const latest = Math.max(state.selectedPage?.latestVersion ?? 0, doc.latestVersion)
  const older = doc.versions.filter(v => v.version < doc.version).sort((a, b) => b.version - a.version)
  const human = older.find(v => v.by?.kind === "person")
  const revision = current?.by?.kind === "agent" && doc.version === latest
  const canCompare = !dirty && !!older.length
  const comparing = canCompare && comparisonVersion === doc.version
  const summary = revision && typeof current.summary === "string" ? current.summary.trim() : ""
  const compareLabel = t("studio.artifacts.compareVersions")
  const versionLabel = (version: number) => t("studio.core.aboutVersion", { version })
  async function place(board:StudioBoard){
    const next=appendPage(board,doc)
    const saved=next===board?board:await saveBoard(workspaceId,next)
    state?.refresh()
    state?.openBoardId(saved.boardId)
  }
  async function command(action: "deletePage" | "openPage") {
    const res = await postStudioPage({
      expectedWorkspaceId: workspaceId, pageId: doc.pageId, action,
      ...(action === "openPage" ? { version: doc.version, themes: readCodevalanchePageThemes() } : {}),
    })
    if (!readPageActionReceipt(await pageResult(res), workspaceId, doc.pageId, res.status)) throw Error()
  }
  async function act(fn: () => void | Promise<void>) {
    setAction("idle")
    try { await fn() }
    catch (cause) { setAction(current => current === "idle" ? { failure: pageFailureKey(cause, "studio.artifacts.error") } : current) }
  }
  /** Only the Linux web view saves without a word; the others show the download themselves. */
  const saveAndTell = (fn: () => void | Promise<void>) => act(async () => {
    await fn()
    if (readCodevalancheDesktopModeFromGlobal().platform === "linux") setAction("saving")
  })
  function save() {
    const blob = new Blob([exportCodevalanchePageHtml(doc.source)], { type: "text/html;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const anchor = window.document.createElement("a")
    anchor.download = (doc.title.replace(/[<>:"/\\|?*\p{Cc}]/gu, "-").replace(/[. ]+$/u, "") || "page") + ".html"
    anchor.href = url
    anchor.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  /** "Restore this version": a new version with this content, by the person (spec decision 3). */
  async function restore(version: number) {
    const key = `${doc.pageId}:${version}:${latest}`
    if (restoring.current?.key !== key) restoring.current = { key, id: newPageRequestId() }
    const res = await postStudioPage({
      action: "restorePageVersion", expectedWorkspaceId: workspaceId, pageId: doc.pageId, version, baseVersion: latest, requestId: restoring.current.id,
    })
    if (!readPageRestoreReceipt(await pageResult(res), workspaceId, doc.pageId, latest, res.status)) throw Error()
    setComparisonVersion(null)
    setPageVersion(null)
    state?.refresh()
  }
  const note = (v: (typeof doc.versions)[number]) => v.summary || (v.by?.restoredFrom ? t("studio.artifacts.restoredFrom", { version: v.by.restoredFrom }) : "")
  async function deletePage() {
    if (!confirm || action === "deleting") return
    setAction("deleting")
    try { await command("deletePage"); removePage(doc.pageId) }
    catch (cause) { setAction({ deleteFailed: pageFailureKey(cause, "studio.artifacts.error") }) }
  }
  const checks = current?.checks
  const status = !checks || checks.timedOut || checks.unavailable ? "checkPending"
    : checks.scriptErrors?.length ? "scriptError" : checks.ok ? "checkPassed" : "checkWarnings"
  const statusLabel = t(`studio.artifacts.${status}`)
  const StatusIcon = status === "checkPassed" ? Check : status === "checkPending" ? Info : Warning
  const author = doc.createdBy?.agent === "person" ? t("studio.artifacts.you") : artifactAgentLabel(doc.createdBy?.agent)
  const controls = [
    { mode: "preview", label: t("studio.componentCopy.desktop"), Icon: Monitor },
    { mode: "mobile", label: t("studio.componentCopy.mobile"), Icon: Smartphone },
    { mode: "source", label: t("studio.artifacts.code"), Icon: CodeXml },
  ] as const
  return <>
    <div data-testid="published-page-toolbar" className="@container flex min-w-0 flex-col gap-1.5 border-b border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-3 py-2">
      <div className="flex min-w-0 items-center gap-1">
        <div className="min-w-0 flex-1 pe-1">
          <h2 className="truncate text-platform-body font-semibold tracking-tight" title={doc.title}>{doc.title}</h2>
          {author && <span className="sr-only">{author}</span>}
        </div>
        {dirty ? <span role="status" title={t("studio.artifacts.pendingEdits")} className="me-2 size-1.5 shrink-0 rounded-full bg-[var(--ui-brand-accent)]">
          <span className="sr-only">{t("studio.artifacts.pendingEdits")}</span>
        </span> : <>
          <span role="status" title={[author, statusLabel].filter(Boolean).join(" · ")} className="flex size-5 shrink-0 items-center justify-center">
            <StatusIcon aria-hidden className={`size-3.5 ${status === "checkPassed" ? "text-[var(--ui-success)]" : status === "scriptError" ? "text-[var(--ui-danger)]" : status === "checkWarnings" ? "text-[var(--ui-warning)]" : "text-[var(--ui-text-muted)]"}`} />
            <span className="sr-only">{statusLabel}</span>
          </span>
        <DropdownMenu><DropdownMenuTrigger asChild>
          <Button variant="unstyled" size="unstyled" title={versionLabel(doc.version)} aria-label={versionLabel(doc.version)}
            className="ui-hover-surface flex h-7 shrink-0 items-center gap-1 rounded-cv-panel px-1.5 text-platform-caption tabular-nums text-[var(--ui-text-muted)]">
            <History aria-hidden className="size-3.5" /><span>{doc.version}</span><ChevronDown aria-hidden className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="cv-page-versions overflow-auto">
            {[...doc.versions].reverse().map(v => <DropdownMenuItem key={v.version} onSelect={() => { setComparisonVersion(null); setPageVersion(v.version === latest ? null : v.version) }}>
              <span className="min-w-0 truncate">{versionLabel(v.version)}{note(v) ? ` · ${note(v)}` : ""}</span>
              {v.version === doc.version && <Check aria-hidden className="ms-auto size-4" />}
            </DropdownMenuItem>)}
          </DropdownMenuContent>
        </DropdownMenu>
        </>}
        <div role="group" aria-label={t("studio.artifacts.view")} className="flex shrink-0 items-center gap-0.5 rounded-cv-panel bg-[var(--ui-bg-muted)] p-0.5">
          {controls.map(({mode: option, label, Icon}) => <Button key={option} variant="unstyled" size="unstyled"
            aria-label={label} title={label} aria-pressed={mode === option}
            data-testid={option === "source" ? "page-source-toggle" : `page-viewport-${option}`}
            onClick={() => {
              setComparisonVersion(null)
              if (option !== "source") lastViewport.current = option
              setMode(option === "source" && mode === option ? lastViewport.current : option)
            }}
            className="ui-hover-surface [--cv-surface-hover:transparent] inline-flex h-7 w-7 items-center justify-center gap-1.5 rounded-[var(--cv-radius-control)] text-platform-caption font-medium text-[var(--ui-text-muted)] aria-pressed:bg-[var(--ui-bg-surface)] aria-pressed:text-[var(--ui-text-primary)] aria-pressed:shadow-xs">
            <Icon aria-hidden className="size-4" />
          </Button>)}
        </div>
        {!dirty && <>
        <DropdownMenu><DropdownMenuTrigger asChild><Button size="icon" variant="ghost" aria-label={t("studio.artifacts.more")}><MoreHorizontal aria-hidden /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => void act(() => navigator.clipboard.writeText(pageAddress(doc.pageId, state.pageVersion)))}><Link2 aria-hidden />{t("studio.remaining.copyLink")}</DropdownMenuItem>
            {Array.isArray(state.boards) && <>
              <DropdownMenuItem data-testid="page-new-board" onSelect={()=>void act(()=>place(newBoard(doc.title)))}><LayoutGrid aria-hidden />{t("studio.artifacts.newBoard")}</DropdownMenuItem>
              {state.boards?.filter(b=>b.frames.length<50&&!b.frames.some(f=>f.pageId===doc.pageId)).map(b=>
                <DropdownMenuItem key={b.boardId} onSelect={()=>void act(()=>place(b))}><Plus aria-hidden />{t("studio.artifacts.addToBoard")} · {b.title}</DropdownMenuItem>)}
            </>}
            <DropdownMenuItem onSelect={() => void saveAndTell(save)}><Download aria-hidden />{t("studio.artifacts.savePage")}</DropdownMenuItem>
            {exportMarkdown && <DropdownMenuItem data-testid="page-save-markdown" onSelect={() => void saveAndTell(exportMarkdown)}><FileText aria-hidden />{t("studio.artifacts.saveMarkdown")}</DropdownMenuItem>}
            {state.canOpenExternally ? <DropdownMenuItem onSelect={() => void act(() => command("openPage"))}><ExternalLink aria-hidden />{t("studio.artifacts.openBrowser")}</DropdownMenuItem> : null}
            <DropdownMenuItem onSelect={() => void act(() => navigator.clipboard.writeText(doc.source))}><Copy aria-hidden />{t("studio.artifacts.copySource")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => { setAction("confirm") }}><Trash2 aria-hidden />{t("studio.core.delete")}</DropdownMenuItem>
          </DropdownMenuContent></DropdownMenu>
        </>}
      </div>
      {!dirty && (status === "checkWarnings" || status === "scriptError") && <Banner tone={status === "scriptError" ? "danger" : "warning"}>{statusLabel}</Banner>}
      {canCompare && <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1">
        <Button size="sm" variant={comparing ? "outline" : "ghost"} data-testid="page-compare-toggle"
          aria-pressed={comparing} onClick={() => setComparisonVersion(comparing ? null : doc.version)} className="max-w-full">
          {comparing ? <X aria-hidden className="size-3.5" /> : <Columns2 aria-hidden className="size-3.5" />}
          <span className="truncate">{compareLabel}</span>
        </Button>
        {proposals && !showProposals && <Button size="sm" variant="ghost" data-testid="page-proposals-toggle" onClick={() => setProposalsShown(doc.version)}>
          {t("studio.artifacts.proposals", { count: proposals.proposals.length })}
        </Button>}
        {revision && <span className="min-w-0 flex-1 truncate text-platform-caption text-[var(--ui-text-muted)]" title={summary || t("studio.artifacts.agentRevision")}>
          {summary || t("studio.artifacts.agentRevision")}
        </span>}
        {revision && human && <Button size="sm" variant="ghost" data-testid="page-restore-person"
          title={t("studio.artifacts.restorePerson", { version: human.version })}
          aria-label={t("studio.artifacts.restorePerson", { version: human.version })}
          onClick={() => void act(() => restore(human.version))} className="ms-auto max-w-full">
          <RotateCcw aria-hidden className="size-3.5" />
          <span className="hidden truncate @[520px]:inline">{t("studio.artifacts.restorePerson", { version: human.version })}</span>
          <span aria-hidden className="tabular-nums @[520px]:hidden">{human.version}</span>
        </Button>}
      </div>}
      {!dirty && state.pageVersion !== null && doc.version < latest && <div className="flex flex-wrap gap-1.5">
        <Button size="sm" variant="outline" onClick={() => setPageVersion(null)}>{t("studio.artifacts.newVersion")}</Button>
        <Button size="sm" variant="outline" data-testid="page-restore-version" onClick={() => void act(() => restore(doc.version))}>{t("studio.artifacts.restoreVersion")}</Button>
      </div>}
    </div>
    {typeof action === "object" && "failure" in action ? <Banner tone="danger">{t(action.failure)}</Banner> : null}
    {action === "saving" ? <Banner tone="info" data-testid="page-saving">{t("studio.artifacts.savingToDownloads")}</Banner> : null}
    {showProposals && !comparing && <CodevalancheStudioPageProposals key={JSON.stringify([doc.pageId, doc.version])} workspaceId={workspaceId} doc={doc}
      previous={proposals.previous} proposals={proposals.proposals} onClose={() => setProposalsShown(null)}
      onSaved={() => { setProposalsShown(null); setPageVersion(null); state?.refresh() }} />}
    {comparing && <CodevalancheStudioPageComparison key={JSON.stringify([workspaceId, doc.pageId, doc.version])} workspaceId={workspaceId} document={doc} versions={older} />}
    <div className={comparing ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"} aria-hidden={comparing} inert={comparing}>{children}</div>
    <ConfirmDialog open={confirm} onOpenChange={open => { if (!open && action !== "deleting") setAction(deleteFailure ? { failure: deleteFailure } : "idle") }} title={t("studio.artifacts.deletePage")} objectName={doc.title}
      confirmLabel={t("studio.core.delete")} isPending={action === "deleting"} error={deleteFailure ? t(deleteFailure) : null} onConfirm={() => void deletePage()} />
  </>
}
