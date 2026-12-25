// The parent owns the navigation and loads page source as JSON before handing it to the isolated frame.
"use client"
import { pageFailureKey, pageResult } from "./codevalancheStudioPageFailures.ts"
import { readStudioPage } from "./codevalancheStudioPageRequests.ts"
import { useEffect, useRef, useState } from "react"
import type { PageFrameControl } from "./CodevalancheStudioPageFrame.tsx"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { BusyIndicator, EmptyState } from "@/components/ui/screen-states"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheStudioLiveArtifact } from "./CodevalancheStudioLiveArtifact.tsx"
import { CodevalancheStudioPageComments, type PageCommentSend } from "./CodevalancheStudioPageComments.tsx"
import { readPageDocument, type PageDocument, type PublishedPage } from "./codevalancheStudioPublishedPages.ts"
import { CodevalancheStudioPageFrame } from "./CodevalancheStudioPageFrame.tsx"
import { CodevalancheStudioPageToolbar, type PageViewMode } from "./CodevalancheStudioPageToolbar.tsx"
import { PageDeletion } from "./CodevalancheStudioPageDeletion.tsx"
import type { PageEditDraft } from "./useCodevalanchePageEdits"
import { pageAddress, readPageLink } from "@/lib/codevalanche/workspace/codevalanchePageLink.ts"
import { useStudioArtifacts } from "./CodevalancheStudioArtifactsContext.tsx"

type Read = { kind: "ready"; document: PageDocument } | { kind: "loading" | "missing" | "newerApp" } | { kind: "error"; failure: ReturnType<typeof pageFailureKey>; kept?: PageDocument }

export function CodevalancheStudioPublishedPage({ workspaceId, page, send, compose, frameSize, inline = false, pinnedVersion, exitFrame, startComment }: { frameSize?:{width:number;height:number};pinnedVersion?:number;exitFrame?:()=>void;startComment?:boolean;inline?: boolean; workspaceId: string; page: PublishedPage; send?: PageCommentSend; compose?: (text: string) => void }) {
  const [read, setRead] = useState<Read>({ kind: "loading" })
  const state = useStudioArtifacts()
  const [mode, setMode] = useState<PageViewMode>("preview")
  const [draft, setDraft] = useState<PageEditDraft | null>(null)
  // Hold on to the editable base during a background refresh, even if a newer
  // document is temporarily unavailable. Discarding reveals the refresh result.
  const [savedVersion, setSavedVersion] = useState<number | null>(null)
  const requested = inline ? pinnedVersion ?? null : state?.pageVersion ?? null
  const previous = useRef<number | null>(null)
  const [notice, setNotice] = useState("")
  const [retry, setRetry] = useState(0)
  const frameControl = useRef<PageFrameControl | null>(null)
  useEffect(() => {
    if (page.supported === false) return
    const controller = new AbortController()
    const query = new URLSearchParams({ expectedWorkspaceId: workspaceId, pageId: page.pageId })
    if (requested !== null) query.set("version", String(requested))
    else if (!inline) query.set("withDraft","1")
    async function load() {
      try {
        const response = await readStudioPage(workspaceId, query, controller.signal)
        if (response.status === 404) { if (!controller.signal.aborted) setRead({ kind: "missing" }); return }
        const doc = readPageDocument(await pageResult(response), workspaceId, page.pageId, requested)
        if (!doc) throw Error()
        if (!controller.signal.aborted) {
          if (previous.current !== null && requested === null && doc.version > previous.current) {
            const label = studioT("studio.core.aboutVersion", { version: doc.version })
            setNotice([label, doc.versions.find(v => v.version === doc.version)?.summary].filter(Boolean).join(" · "))
          }
          previous.current = doc.version
          setRead({ kind: "ready", document: doc })
        }
      } catch (cause) {
        const failure = pageFailureKey(cause, "studio.artifacts.error")
        // A refresh that failed says nothing about the page already read; a version the person asked for is another page.
        if (!controller.signal.aborted) setRead(current => failure === "studio.artifacts.pageNewerApp"
          ? { kind: "newerApp" }
          : { kind: "error", failure, kept: inline || requested !== null ? undefined : current.kind === "ready" ? current.document : current.kind === "error" ? current.kept : undefined })
      }
    }
    void load()
    return () => controller.abort()
  }, [workspaceId, page.pageId, page.latestVersion, page.supported, requested, retry, inline])
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(""), 4000)
    return () => clearTimeout(timer)
  }, [notice])
  if (!draft && (page.supported === false || read.kind === "newerApp")) return <EmptyState variant="inline" message={studioT("studio.artifacts.pageNewerApp")} />
  if (!draft && read.kind === "loading") return <BusyIndicator showLabel label={studioT("studio.artifacts.loading")} />
  if (!draft && read.kind === "missing") return <>
    <EmptyState variant="inline" message={studioT("studio.artifacts.pageMissing")} />
    {requested !== null && state?.pages.some(row => row.pageId === page.pageId) ?
      <Button variant="outline" size="sm" onClick={() => state.setPageVersion(null)}>{studioT("studio.artifacts.newVersion")}</Button> : null}
  </>
  const doc = draft?.doc ?? (read.kind === "ready" ? read.document : read.kind === "error" ? read.kept : null)
  const failure = read.kind === "error" ? read.failure : "studio.artifacts.error"
  // The saved file no longer matches its record. The version before it can be opened and restored, and the page deleted.
  const unverified = !inline && state !== null && failure === "studio.artifacts.pageUnverified"
  const before = (requested ?? page.latestVersion) - 1
  const failed = <Banner tone="danger" action={<div className="flex flex-wrap gap-1.5">
    <Button variant="outline" size="sm" onClick={() => setRetry(n => n + 1)}>{studioT("studio.core.retry")}</Button>
    {unverified && before > 0 ? <Button variant="outline" size="sm" data-testid="page-unverified-before" onClick={() => state.setPageVersion(before)}>{studioT("studio.core.aboutVersion", { version: before })}</Button> : null}
    {unverified ? <PageDeletion workspaceId={workspaceId} page={page} onDeleted={() => state.removePage(page.pageId)} /> : null}
  </div>}>{studioT(failure)}</Banner>
  if (!doc) return failed
  const newest = Math.max(page.latestVersion, read.kind === "ready" ? read.document.latestVersion : 0, state?.selectedPage?.latestVersion ?? 0)
  const share = send && savedVersion === doc.version ? async () => {
    const prompt = studioT("studio.artifacts.editsPrompt", { page: pageAddress(doc.pageId, doc.version), version: doc.version })
    if (compose) { compose(prompt); return true }
    const result = await send(prompt)
    return !!result && result.accepted
  } : undefined
  function openLink(href: string) {
    const target = readPageLink(href)
    if (target) state?.openPageId(target.pageId, target.version)
  }
  if (inline) return <CodevalancheStudioPageFrame title={doc.title} source={doc.source} onOpenPageLink={openLink} />
  return <>
    <CodevalancheStudioPageToolbar dirty={!!draft} document={doc} mode={mode} setMode={setMode}
      exportMarkdown={async () => {
        const { exportPageMarkdown } = await import("./studioPageMarkdownExport")
        await exportPageMarkdown(doc.title, await frameControl.current?.exportDocument() || doc.source)
      }}>
    {read.kind === "error" && !draft ? failed : null}
    {notice && !draft ? <div role="status" className="truncate bg-[var(--ui-bg-muted)] px-4 py-1 text-platform-caption">{notice}</div> : null}
    <CodevalancheStudioLiveArtifact published source={mode === "source" && draft ? draft.source() : doc.source} showSource={mode === "source"}>
      <CodevalancheStudioPageComments controlRef={frameControl} exitFrame={exitFrame} startComment={startComment} key={doc.pageId} workspaceId={workspaceId} conversationId={state?.conversationId ?? null} document={doc}
        onDraft={setDraft} conflict={doc.version < newest || read.kind === "missing"} share={share} onSaved={version => {
          setSavedVersion(version)
          state?.setPageVersion(null)
          state?.refresh()
          setRetry(n => n + 1)
        }}
        frameSize={mode === "mobile" ? undefined : frameSize} mobile={mode === "mobile"} latest={!!draft || doc.version >= newest} refreshKey={state?.pages} send={send} compose={compose}
        onOpenPageLink={openLink} />
    </CodevalancheStudioLiveArtifact>
    </CodevalancheStudioPageToolbar>
  </>
}
