"use client"
import { pageFailureKey, pageResult } from "./codevalancheStudioPageFailures.ts"
import { postStudioPage } from "./codevalancheStudioPageRequests.ts"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { EmptyState } from "@/components/ui/screen-states"
import { Check, Copy, Ellipsis as MoreHorizontal, ExternalLink, FolderOpen, ZoomIn, ZoomOut } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { SearchField } from "@/components/ui/search-field"
import { ChipGroup } from "@/components/ui/chip-group"
import { Breadcrumb } from "@/components/ui/breadcrumb"
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { translateCodevalancheStudio as t, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { useStudioArtifacts } from "./CodevalancheStudioArtifactsContext.tsx"
import { CodevalancheStudioPaneHeader, CodevalancheStudioPaneTitle } from "./CodevalancheStudioPaneChrome.tsx"
import { CodevalancheStudioFileMarkdownPreview } from "./CodevalancheStudioFileMarkdownPreview.tsx"
import { CodevalancheStudioLiveArtifact } from "./CodevalancheStudioLiveArtifact.tsx"
import { CodevalancheStudioArtifactTable } from "./CodevalancheStudioArtifactTable.tsx"
import { CodevalancheStudioPageFrame } from "./CodevalancheStudioPageFrame.tsx"
import type { PublishedPage } from "./codevalancheStudioPublishedPages.ts"
import { readPageLink } from "@/lib/codevalanche/workspace/codevalanchePageLink.ts"
import type { WorkspaceArtifact } from "@/lib/codevalanche/workspace/workspaceArtifactsModel.ts"
import { CodevalancheStudioBoard } from "./CodevalancheStudioBoard.tsx"
import { PageGlyph } from "./CodevalancheStudioPublishedPageCards.tsx"
import { CodevalancheStudioPublishedPage } from "./CodevalancheStudioPublishedPage.tsx"
import type { PageCommentSend } from "./CodevalancheStudioPageComments.tsx"
import { CodevalancheFileRowIcon } from "./CodevalancheFileRowIcon.tsx"
import { artifactAgentLabel } from "./codevalancheStudioArtifactTargets.ts"
import { newPageRequestId } from "@/lib/desktop/codevalanchePageRequestId.ts"
import {
  filterCodevalancheStudioArtifacts,
  listCodevalancheStudioArtifactFilters,
  searchCodevalancheStudioPages,
  type CodevalancheStudioArtifactFilter,
} from "./codevalancheStudioArtifactFilters.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const FILTER_LABEL: Readonly<Record<CodevalancheStudioArtifactFilter, CodevalancheStudioLocaleKey>> = {
  all: "studio.artifacts.all", pages: "studio.artifacts.pages", image: "studio.artifacts.filterImages", document: "studio.artifacts.filterDocuments",
  data: "studio.artifacts.filterData", web: "studio.artifacts.filterWeb", code: "studio.artifacts.filterCode",
}

/**
 * 1.1.36, bug 14: the list's sections. Files from this conversation first;
 * the rest are "other tasks in this project", or simply "in this project"
 * when this conversation made none (never "other conversations" over a list
 * that holds nothing else).
 */
function sectionCodevalancheStudioArtifacts<T>(current: readonly T[], others: readonly T[]): { label: CodevalancheStudioLocaleKey; rows: readonly T[] }[] {
  if (current.length === 0) return others.length ? [{ label: "studio.artifacts.inThisProject", rows: others }] : []
  return [{ label: "studio.artifacts.thisConversation", rows: current }, ...(others.length ? [{ label: "studio.artifacts.otherTasks" as const, rows: others }] : [])]
}

type ArtifactsViewState = Pick<NonNullable<ReturnType<typeof useStudioArtifacts>>,
  "workspaceId" | "workspaceRoot" | "conversationId" | "selected" | "documents" | "file" | "phase" | "error" | "canOpenExternally"
  | "refresh" | "select" | "open" | "isUnseen" | "onShowInFiles" | "openDefault"
  | "selectedOrigin" | "pages" | "selectedPage" | "openPage" | "openPageId"> & Partial<Pick<NonNullable<ReturnType<typeof useStudioArtifacts>>, "boards"|"boardId"|"openBoardId"|"readFailure"|"openFailure">>

export function CodevalancheStudioArtifactsPane(input: { controls: ReactNode; sendPageComments?: PageCommentSend; composePageComments?: (text: string) => void }) {
  const state = useStudioArtifacts()
  return <CodevalancheStudioArtifactsView state={state} controls={input.controls} sendPageComments={input.sendPageComments} composePageComments={input.composePageComments} />
}

export function CodevalancheStudioArtifactsView(input: {
  controls: ReactNode
  state: ArtifactsViewState | null
  copyText?: (value: string) => Promise<void>
  sendPageComments?: PageCommentSend
  composePageComments?: (text: string) => void
}) {
  const { state } = input
  const [mode, setMode] = useState("preview")
  const [query, setQuery] = useState("")
  const [filter, setFilter] = useState<CodevalancheStudioArtifactFilter>("all")
  const [copiedScope, setCopiedScope] = useState<string | null>(null)
  const [copyErrorScope, setCopyErrorScope] = useState<string | null>(null)
  const [keepError, setKeepError] = useState<{ scope: string; key: ReturnType<typeof pageFailureKey> } | null>(null)
  // One click is one request: repeated while it runs, the store answers with the same page.
  const keeping = useRef<{ path: string; id: string } | null>(null)
  const copyScope = JSON.stringify([state?.workspaceId, state?.workspaceRoot, state?.selected, state?.file?.modifiedAt, state?.file?.content])
  const copyScopeRef = useRef(copyScope), copyTicketRef = useRef(0)
  if (copyScopeRef.current !== copyScope) { copyScopeRef.current = copyScope; copyTicketRef.current++ }
  useEffect(() => () => { copyTicketRef.current++ }, [])
  const { translator } = useCodevalancheStudioLocalization()
  useEffect(() => { setMode("preview") }, [state?.selected])
  useEffect(() => { setCopiedScope(null); setCopyErrorScope(null); setKeepError(null) }, [copyScope])
  const copied = copiedScope === copyScope
  async function copy(value: string, content = false) {
    const scope = copyScope, ticket = ++copyTicketRef.current
    setCopyErrorScope(null)
    try {
      if (input.copyText) await input.copyText(value)
      else await navigator.clipboard.writeText(value)
      if (copyScopeRef.current !== scope || copyTicketRef.current !== ticket) return
      if (content) setCopiedScope(scope)
    } catch {
      if (copyScopeRef.current === scope && copyTicketRef.current === ticket) setCopyErrorScope(scope)
    }
  }
  if (!state) return <><CodevalancheStudioPaneHeader controls={input.controls}><CodevalancheStudioPaneTitle>{t("studio.panes.artifacts")}</CodevalancheStudioPaneTitle></CodevalancheStudioPaneHeader><EmptyState variant="inline" className="p-4 text-platform-body text-[var(--cv-fg-muted)]" message={t("studio.artifacts.empty")} /></>
  const file = state.file
  const record = state.documents.find(row => row.path === state.selected && (file?.kind !== "html" || row.conversationId === state.selectedOrigin?.artifactConversationId))
  const fullPath = (path: string) => `${state.workspaceRoot.replace(/^local:/u, "").replace(/[\\/]$/u, "")}/${path}`
  /** "Keep as page" (path B): the file is copied into the project's pages as version 1, then opened. */
  async function keep(path: string) {
    if (!state) return
    setKeepError(null)
    if (keeping.current?.path !== path) keeping.current = { path, id: newPageRequestId() }
    try {
      const response = await postStudioPage({
        action: "keepAsPage", expectedWorkspaceId: state.workspaceId, path, requestId: keeping.current.id,
      })
      const body = await pageResult(response)
      if (typeof body.pageId !== "string") throw Error()
      keeping.current = null
      state.refresh()
      state.openPageId(body.pageId, null)
    } catch (cause) { if (copyScopeRef.current === copyScope) setKeepError({ scope: copyScope, key: pageFailureKey(cause, "studio.artifacts.error") }) }
  }
  const menu = (path: string, missing = false, origin?: WorkspaceArtifact) => <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label={t("studio.artifacts.more")}><MoreHorizontal aria-hidden className="size-[var(--cv-icon)]" /></Button></DropdownMenuTrigger><DropdownMenuContent align="end">
    {(!origin?.fromAgentCopy || origin.conversationId === state.conversationId) ? <DropdownMenuItem onSelect={() => state.onShowInFiles(path)}>{t("studio.artifacts.showFiles")}</DropdownMenuItem> : null}
    {!missing && state.canOpenExternally ? <DropdownMenuItem onSelect={() => void state.openDefault(path, origin)}>{t("studio.artifacts.openDefault")}</DropdownMenuItem> : null}
    <DropdownMenuItem onSelect={() => void copy(origin?.fromAgentCopy || state.selectedOrigin?.agentConversationId ? path : fullPath(path))}>{t("studio.artifacts.copyPath")}</DropdownMenuItem>
    {!missing && !origin?.fromAgentCopy && /\.html$/iu.test(path) ? <DropdownMenuItem onSelect={() => void keep(path)}>{t("studio.artifacts.keepAsPage")}</DropdownMenuItem> : null}
  </DropdownMenuContent></DropdownMenu>
  const filters = listCodevalancheStudioArtifactFilters(state.documents.map(row => row.path), state.pages.length)
  const activeFilter = filters.some(option => option.value === filter) ? filter : "all"
  const shown = activeFilter === "pages" ? [] : filterCodevalancheStudioArtifacts(state.documents, { query, filter: activeFilter })
  const visiblePages = activeFilter === "all" || activeFilter === "pages" ? searchCodevalancheStudioPages(state.pages, query, agent => agent === "person" ? t("studio.artifacts.you") : artifactAgentLabel(agent)) : []
  const items: (PublishedPage | WorkspaceArtifact)[] = [...visiblePages, ...shown]
  const conversation = state.conversationId ?? "default"
  const fromConversation = (row: PublishedPage | WorkspaceArtifact) => ("pageId" in row ? row.createdBy?.conversationId : row.conversationId) === conversation
  const sections = sectionCodevalancheStudioArtifacts(items.filter(fromConversation), items.filter(row => !fromConversation(row)))
  // Like the coordinator's side panel: "Artifacts › accounts.svg"; the first segment goes back to the list.
  const board = state.boards?.find(b=>b.boardId===state.boardId)
  const boardRows = (state.boards??[]).filter(b=>(activeFilter==="all"||activeFilter==="pages") && b.title.toLowerCase().includes(query.trim().toLowerCase()))
  const selectedName = state.boardId ? board?.title ?? t("studio.artifacts.board") : state.selectedPage ? t("studio.artifacts.pages") : (state.selected ? (file?.title ?? state.selected.split("/").pop()!) : null)
  return <>
    <CodevalancheStudioPaneHeader controls={input.controls}><Breadcrumb testId="artifacts-breadcrumb" ariaLabel={t("studio.artifacts.path")}
      items={selectedName ? [{ id: "artifacts", label: t("studio.panes.artifacts"), onSelect: () => { state.select(null); setMode("preview") } }, { id: "file", label: selectedName, title: state.selected! }]
        : [{ id: "artifacts", label: t("studio.panes.artifacts") }]} /></CodevalancheStudioPaneHeader>
    {state.openFailure ? <Banner tone="danger" className="m-4">{t(state.openFailure)}</Banner> : null}
    {state.error && !state.selected ? <Banner tone="danger" className="m-4" actionPlacement="end" action={<Button variant="outline" size="sm" onClick={state.refresh}>{t("studio.core.retry")}</Button>}> {t(state.readFailure ?? "studio.artifacts.error")}</Banner> : null}
    {copyErrorScope === copyScope ? <Banner tone="danger" className="m-4">{t("studio.artifacts.copyFailed")}</Banner> : null}
    {keepError?.scope === copyScope ? <Banner tone="danger" className="m-4">{t(keepError.key)}</Banner> : null}
    {state.boardId ? <CodevalancheStudioBoard key={state.workspaceId+state.boardId} workspaceId={state.workspaceId} boardId={state.boardId} seed={board}
      conversationId={state.conversationId} refresh={state.refresh} send={input.sendPageComments} compose={input.composePageComments}/> : state.selectedPage ? <CodevalancheStudioPublishedPage key={JSON.stringify([state.workspaceId, state.selectedPage.pageId])} workspaceId={state.workspaceId} page={state.selectedPage} send={input.sendPageComments} compose={input.composePageComments} /> : state.selected ? <>
      <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-[var(--cv-border-subtle)] px-4 py-3">
        <div className="min-w-[calc(var(--cv-u)*72)] flex-1"><h2 className="truncate text-platform-label font-medium text-[var(--cv-fg)]">{file?.title ?? state.selected.split("/").pop()}</h2>
          <p className="truncate text-platform-caption text-[var(--cv-fg-muted)]">{[artifactAgentLabel(record?.agent), record?.createdAt ? new Date(record.createdAt).toLocaleTimeString(translator.formattingLocale, { hour: "2-digit", minute: "2-digit" }) : null,
            file?.modifiedAt && Date.now() - Date.parse(file.modifiedAt) < 10_000 ? t("studio.artifacts.updated") : null].filter(Boolean).join(" · ")}</p></div>
        <div className="flex max-w-full flex-wrap items-center gap-2" data-testid="artifacts-file-actions">
          {file?.content != null ? <SegmentedControl value={mode} onValueChange={setMode} ariaLabel={t("studio.artifacts.view")}
            options={[{ value: "preview", label: t("studio.artifacts.preview") }, { value: "source", label: t(file.kind === "markdown" ? "studio.artifacts.markdown" : "studio.artifacts.code") }]} /> : null}
          {file?.content != null ? (
            <Button
              variant="ghost"
              size="icon"
              data-testid="artifacts-copy-content"
              data-copied={copied ? "true" : undefined}
              aria-label={t(copied ? "studio.artifacts.copied" : "studio.artifacts.copy")}
              title={t(copied ? "studio.artifacts.copied" : "studio.artifacts.copy")}
              onClick={() => void copy(file.content!, true)}
            >
              {copied
                ? <Check aria-hidden className="size-[var(--cv-icon)] text-[var(--cv-success)]" />
                : <Copy aria-hidden className="size-[var(--cv-icon)]" />}
            </Button>
          ) : null}
          {!record?.fromAgentCopy || record.conversationId === state.conversationId ? <Button
            variant="ghost"
            size="icon"
            data-testid="artifacts-show-in-files"
            aria-label={t("studio.artifacts.showFiles")}
            title={t("studio.artifacts.showFiles")}
            onClick={() => state.onShowInFiles(state.selected!)}
          >
            <FolderOpen aria-hidden className="size-[var(--cv-icon)]" />
          </Button> : null}
          {!file?.missing && state.canOpenExternally ? (
            <Button
              variant="ghost"
              size="icon"
              data-testid="artifacts-open-default"
              aria-label={t("studio.artifacts.openDefault")}
              title={t("studio.artifacts.openDefault")}
              onClick={() => void state.openDefault(state.selected!, record)}
            >
              <ExternalLink aria-hidden className="size-[var(--cv-icon)]" />
            </Button>
          ) : null}
          {menu(state.selected, file?.missing, record)}
        </div>
      </div>
      {state.phase === "error" ? <Banner tone="danger" className="m-4" action={<Button variant="outline" size="sm" onClick={state.refresh}>{t("studio.core.retry")}</Button>}>{t(state.readFailure ?? "studio.artifacts.error")}</Banner>
        : state.phase === "loading" || !file ? <p role="status" className="p-4 text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.artifacts.loading")}</p>
        : file.missing ? <p role="status" className="p-4 text-platform-body text-[var(--cv-warning)]">{t("studio.artifacts.missing")}</p>
        : (file.kind === "html" || file.kind === "table") && file.content != null ?
          <CodevalancheStudioLiveArtifact key={JSON.stringify([state.workspaceId, file.path])} source={file.content} showSource={mode === "source"}>
            {file.kind === "table" ? <CodevalancheStudioArtifactTable content={file.content} path={file.path} />
              : <CodevalancheStudioPageFrame title={file.title} source={file.content} onOpenPageLink={href => {
                const target = readPageLink(href)
                if (target) state.openPageId(target.pageId, target.version)
              }} />}
          </CodevalancheStudioLiveArtifact>
        : mode === "source" && file.content != null ? <pre data-testid="artifact-source" className="min-h-0 flex-1 overflow-auto p-6 font-mono text-platform-caption whitespace-pre-wrap text-[var(--cv-fg)]">{file.content}</pre>
        : file.kind === "markdown" && file.content != null ? <CodevalancheStudioFileMarkdownPreview content={file.content} />
        : file.kind === "image" ? <ArtifactImage key={`${file.path}:${file.modifiedAt ?? ""}`} title={file.title} url={`${codevalancheRoutePath("/api/codevalanche/workspaces/:param/chat-attachments/produced", state.workspaceId)}?${new URLSearchParams({ path: file.path, v: file.modifiedAt ?? "" })}`} onOpen={state.canOpenExternally ? () => void state.openDefault(file.path) : undefined} />
        : file.content != null ? <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap p-6 text-platform-body text-[var(--cv-fg)]">{file.content}</pre>
        : <ArtifactFallback onOpen={state.canOpenExternally ? () => void state.openDefault(file.path) : undefined} />}
    </> : <div className="min-h-0 flex-1 overflow-auto" data-testid="artifacts-all">
      {boardRows.map(row=><Button variant="ghost" key={row.boardId} className="mx-3 mt-2 justify-start" onClick={()=>state.openBoardId?.(row.boardId)}>
        <PageGlyph/><span className="truncate">{row.title}</span><span className="ms-auto text-platform-caption">{t("studio.artifacts.board")} · {row.frames.length}</span></Button>)}
      {!state.boards?.length && state.documents.length === 0 && state.pages.length === 0 ? <EmptyState variant="inline" className="p-4 text-platform-body text-[var(--cv-fg-muted)]" message={t("studio.artifacts.empty")} /> : <div className="flex flex-col gap-2 px-4 pt-4" data-testid="artifacts-tools">
        <SearchField size="sm" data-testid="artifacts-search" value={query} onValueChange={setQuery} placeholder={t("studio.artifacts.search")} aria-label={t("studio.artifacts.search")} clearLabel={t("studio.componentCopy.clearSearch")} />
        {filters.length > 2 || state.pages.length > 0 ? <ChipGroup ariaLabel={t("studio.artifacts.filter")} value={activeFilter} onValueChange={setFilter}
          options={filters.map(option => ({ value: option.value, label: t(FILTER_LABEL[option.value]), count: option.count, testId: `artifacts-filter-${option.value}` }))} /> : null}
      </div>}
      {state.pages.length >= 200 ? <Banner tone="warning">{t("studio.artifacts.pageLimit")}</Banner> : null}
      {(state.documents.length > 0 || state.pages.length > 0) && boardRows.length === 0 && visiblePages.length === 0 && shown.length === 0 ? (
        <EmptyState
          testId="artifacts-no-match"
          className="px-4 py-4"
          message={t("studio.artifacts.noMatch")}
          actionLabel={t("studio.boards.showAll")}
          onAction={() => { setQuery(""); setFilter("all") }}
        />
      ) : null}
      {sections.map(({ label, rows }) => <section key={label} data-testid="artifacts-section" data-section={label}>
        <h3 className="flex items-center justify-between px-4 pt-4 pb-2 text-platform-caption font-medium text-[var(--cv-fg-muted)]"><span>{t(label)}</span><span>{rows.length}</span></h3>
        {rows.map(row => {
          if ("pageId" in row) return row.supported === false ? <div key={row.pageId} className="px-4 py-2"><span className="block text-platform-label text-[var(--cv-fg)]">{row.title}</span>
            <span className="block text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.artifacts.pageNewerApp")}</span>
          </div> : <div key={row.pageId} className="ui-hover-surface group flex min-w-0 items-center gap-1 rounded-[var(--cv-radius-control)] px-2">
            <Button variant="unstyled" size="unstyled" aria-label={row.title} className="flex min-w-0 flex-1 items-center gap-3 rounded-[var(--cv-radius-control)] px-2 py-3 text-start" onClick={() => state.openPage(row)}>
              <PageGlyph /><span className="min-w-0 flex-1">
                <span className="block truncate text-platform-label font-semibold text-[var(--cv-fg)]">{row.title}</span>
                {row.createdBy?.agent && <span className="block truncate text-platform-caption text-[var(--cv-fg-muted)]">{row.createdBy.agent === "person" ? t("studio.artifacts.you") : artifactAgentLabel(row.createdBy.agent)}</span>}
              </span>
              <span className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.core.aboutVersion", { version: row.latestVersion })}</span>
            </Button>
          </div>
          const segments = row.path.split("/")
          const fileName = segments.pop() ?? row.path
          const parentPath = segments.join("/")
          return <div key={row.path} data-testid="artifact-row" data-path={row.path} className="ui-hover-surface group flex min-w-0 items-center gap-1 rounded-[var(--cv-radius-control)] px-2">
            <Button variant="unstyled" size="unstyled" className="flex min-w-0 flex-1 items-center gap-3 rounded-[var(--cv-radius-control)] px-2 py-3 text-start" onClick={() => state.open(row.path, row)}>
              <CodevalancheFileRowIcon path={row.path} /><span className="min-w-0 flex-1"><span className="block truncate text-platform-label text-[var(--cv-fg)]">{fileName}</span><span className="block truncate text-platform-caption text-[var(--cv-fg-muted)]">{row.missing ? <><span className="text-[var(--cv-warning)]">{t("studio.artifacts.missing")}</span>{" · "}</> : null}{[artifactAgentLabel(row.agent), parentPath || null].filter(Boolean).join(" · ")}</span></span>
              {state.isUnseen(row.path) ? <span aria-label={t("studio.artifacts.new")} title={t("studio.artifacts.new")} className="size-1.5 shrink-0 rounded-full bg-[var(--cv-accent)]" /> : null}
            </Button>{row.createdAt ? <time dateTime={row.createdAt} title={new Date(row.createdAt).toLocaleString(translator.formattingLocale)} className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">{new Date(row.createdAt).toLocaleTimeString(translator.formattingLocale, { hour: "2-digit", minute: "2-digit" })}</time> : null}{menu(row.path, row.missing, row)}
          </div>
        })}
      </section>)}
    </div>}
  </>
}
function ArtifactFallback(input: { onOpen?: () => void }) {
  return <div className="p-4"><p className="mb-3 text-platform-body text-[var(--cv-fg-muted)]">{t("studio.artifacts.unsupported")}</p>{input.onOpen ? <Button variant="outline" size="sm" onClick={input.onOpen}>{t("studio.artifacts.openDefault")}</Button> : null}</div>
}
function ArtifactImage(input: { title: string; url: string; onOpen?: () => void }) {
  const [failed, setFailed] = useState(false)
  const [zoom, setZoom] = useState(100)
  return failed ? <ArtifactFallback onOpen={input.onOpen} /> : (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-end gap-1 border-b border-[var(--cv-border-subtle)] px-4 py-1" data-testid="artifact-image-zoom">
        {zoom > 50 ? <Button type="button" variant="ghost" size="icon-sm" aria-label={t("studio.artifacts.zoomOut")} onClick={() => setZoom(current => Math.max(50, current - 25))}><ZoomOut aria-hidden className="size-[var(--cv-icon-sm)]" /></Button> : null}
        <Button type="button" variant="ghost" size="xs" className="tabular-nums" onClick={() => setZoom(100)}>{zoom}%</Button>
        {zoom < 200 ? <Button type="button" variant="ghost" size="icon-sm" aria-label={t("studio.artifacts.zoomIn")} onClick={() => setZoom(current => Math.min(200, current + 25))}><ZoomIn aria-hidden className="size-[var(--cv-icon-sm)]" /></Button> : null}
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <img
          alt={input.title}
          src={input.url}
          onError={() => setFailed(true)}
          style={zoom === 100 ? undefined : { width: `${zoom}%`, maxWidth: "none" }}
          className="mx-auto max-h-full max-w-full object-contain"
        />
      </div>
    </div>
  )
}
