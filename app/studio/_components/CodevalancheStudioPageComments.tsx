// Comments on a published page (mandate 8). The person picks a place in comment mode, writes, and sends
// the open threads to the agent through the conversation's own send path. A pick that comes from the page
// only opens the comment box: every write, send, resolve and delete needs the person's click here.
"use client"
import { usePageCommentImages } from "./usePageCommentImages"
import { openPageTurn } from "@/lib/desktop/codevalancheOpenPage.ts"
import { isThreadActionReceipt } from "../../../lib/generated/contracts/workspace-routes/page-edit-replies.ts"
import { pageFailureKey, pageResult } from "./codevalancheStudioPageFailures.ts"
import { postStudioPage, readStudioPage } from "./codevalancheStudioPageRequests.ts"
import { newPageRequestId } from "@/lib/desktop/codevalanchePageRequestId.ts"
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { StudioAnnotationChipsContext } from "./containers/useStudioAnnotationChips"
import { buildCodevalanchePagePointChip } from "@/lib/desktop/codevalanchePagePointChip.ts"
import { CodevalancheStudioPageEditor, type PageTool } from "./CodevalancheStudioPageEditor"
import { Check, Eye, EyeOff, List, RotateCcw, Trash2, X } from "@/components/ui/icons"
import { CodevalancheStudioPagePins } from "./CodevalancheStudioPagePins"
import { CodevalancheStudioPageCommentComposer } from "./CodevalancheStudioPageCommentComposer"
import { CodevalancheStudioPageRegion } from "./CodevalancheStudioPageRegion"
import { CodevalancheStudioPageAskBar } from "./CodevalancheStudioPageAskBar"
import { CodevalancheStudioPageMargin } from "./CodevalancheStudioPageMargin"
import { pageAddress } from "@/lib/codevalanche/workspace/codevalanchePageLink.ts"
import type { PageEditPorts } from "./useCodevalanchePageEdits"
import { commentTargets, locateTargets, regionPick, togglePageTarget, type StartedComment } from "./codevalanchePageSelection"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as t, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { PagePick } from "@/lib/desktop/codevalanchePageFrameMessages.ts"
import type { PageSnapshotElement } from "@/lib/desktop/codevalanchePageAnchors.ts"
import { buildCodevalanchePageCommentDraft, buildCodevalanchePageCommentTurns, latestPageCommentText } from "@/lib/desktop/codevalanchePageCommentTurn.ts"
import { placePageThreads, readPageThreads, readThreadList, unsentOpenPageThreads, type PageThread } from "@/lib/desktop/codevalanchePageThreads.ts"
import { CodevalancheStudioPageFrame, type PageFrameCommentEvent, type PageFrameControl } from "./CodevalancheStudioPageFrame.tsx"
import { useStudioThreadTitle } from "./CodevalancheStudioArtifactsContext.tsx"
import { artifactAgentLabel } from "./codevalancheStudioArtifactTargets.ts"
import type { PageDocument } from "./codevalancheStudioPublishedPages.ts"

/** The conversation's send door; a verdict without `accepted: true` means nothing was sent. */
export type PageCommentSend = (prompt: string, attachments?: File[]) => Promise<{ accepted: boolean; turnId?: string } | false>

type Props = PageEditPorts & {
  /** Also receives the displayed page's control, for actions outside the comment layer (export). */
  controlRef?: { current: PageFrameControl | null }
  exitFrame?: ()=>void
  startComment?:boolean
  share?: () => Promise<boolean>
  frameSize?: { width: number; height: number }
  mobile?: boolean
  workspaceId: string
  conversationId: string | null
  document: PageDocument
  /** True when the newest version is on screen: comments are written only there. */
  latest: boolean
  /** Changes whenever the project's page list is read again, so agent replies show up. */
  refreshKey: unknown
  send?: PageCommentSend
  /** Set for an agent that takes only what the person writes (Antigravity): the comments go into the message box instead. */
  compose?: (text: string) => void
  onOpenPageLink: (href: string) => void
}

/** 32 hex characters from the platform's random source; also works outside a secure context. */
const newId = newPageRequestId
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/u

function DraftOutline({ draft, frameTop }: { draft: { pick: Pick<PagePick, "rect">; number?: number }; frameTop: number }) {
  const { number } = draft
  return <span aria-hidden data-testid={number ? "page-comment-selection" : undefined}
    className={`pointer-events-none absolute rounded-cv-control bg-[color-mix(in_srgb,var(--ui-brand-accent)_12%,transparent)] ${number ? "" : "border-2 border-[var(--ui-brand-accent)]"}`}
    style={{ left: draft.pick.rect.x, top: frameTop + draft.pick.rect.y, width: draft.pick.rect.width, height: draft.pick.rect.height }}>
    {number && <span className="cv-page-pin absolute end-0 top-0 grid size-6 place-items-center rounded-full border-2 border-[var(--ui-bg-surface)] bg-[var(--ui-brand-accent)] font-semibold tabular-nums text-[var(--ui-brand-accent-contrast)] shadow-xs">
      {number}
    </span>}
  </span>
}

export function CodevalancheStudioPageComments({ controlRef, exitFrame, frameSize, startComment, onDraft, onSaved, conflict, share, mobile = false, workspaceId, conversationId, document: doc, latest, refreshKey, send, compose, onOpenPageLink }: Props) {
  const { translator } = useCodevalancheStudioLocalization(), agent = useStudioThreadTitle()(conversationId)
  const capture = usePageCommentImages(workspaceId, conversationId, doc.pageId)
  const pendingArea = useRef<string | null>(null)
  const [threads, setThreads] = useState<PageThread[]>([])
  const [tool, setTool] = useState<PageTool>("interact")
  const [frameSource,setFrameSource] = useState(doc.source)
  useEffect(()=>setFrameSource(doc.source),[doc.source])
  const [pick, setPick] = useState<PagePick | null>(null)
  type Panel = "canvas" | "region" | "open" | "resolved" | { thread: string }
  const [{ panel, hidden }, setView] = useState<{ panel: Panel; hidden: boolean }>({ panel: "canvas", hidden: false })
  const region = panel === "region"
  const list = panel === "open" || panel === "resolved"
  const showResolved = panel === "resolved"
  const selected = typeof panel === "object" ? panel.thread : null
  const closePanel = () => setView(view => ({ ...view, panel: "canvas" }))
  const writing = useRef(false)
  const revision = useRef(0)
  const commenting = tool === "comment"
  const selectTool = useCallback((tool: PageTool) => {
    setView(view => ({ panel: "canvas", hidden: tool !== "comment" && view.hidden }))
    setTool(tool); setDraft(null); setPick(null)
  }, [])
  const [draft, setDraft] = useState<StartedComment | null>(null)
  const drafting = useRef(false)
  drafting.current = latest && !!draft?.text.trim()
  const [elements, setElements] = useState<readonly PageSnapshotElement[] | null>(null)
  const [marks, setMarks] = useState<{ id: string; rect: PagePick["rect"] }[]>([])
  const [activity, setActivity] = useState<{ busy: boolean; issue: ReturnType<typeof pageFailureKey> | "refused" | null }>({ busy: false, issue: null })
  const { busy, issue } = activity
  const refuse = () => setActivity(current => ({ ...current, issue: current.issue ?? "refused" }))
  const [replies, setReplies] = useState<Record<string, string>>({})
  const control = useRef<PageFrameControl | null>(null)
  const frameBox = useRef<HTMLDivElement>(null)
  const sideBox = useRef<HTMLDivElement>(null)
  // Wide enough for a margin beside the page: comments sit there, like Claude Docs.
  const row = useRef<HTMLDivElement>(null)
  const [roomForMargin, setRoomForMargin] = useState(false)
  useEffect(() => {
    if (!row.current) return
    const observer = new ResizeObserver(([entry]) => setRoomForMargin(entry.contentRect.width >= 760))
    observer.observe(row.current)
    return () => observer.disconnect()
  }, [])
  // "Point": a picked element becomes a chip beside the main composer, where the person writes the request.
  const chipSink = useContext(StudioAnnotationChipsContext)
  const [pointNotice, setPointNotice] = useState<string | null>(null)
  const pointRef = useRef<(pick: PagePick) => void>(() => {})
  pointRef.current = pick => {
    if (!chipSink) return
    const box = frameBox.current?.querySelector("iframe")
    const chip = buildCodevalanchePagePointChip({ id: newId(), pick, pageId: doc.pageId, version: doc.version,
      viewport: { width: box?.clientWidth || pick.rect.x + pick.rect.width, height: box?.clientHeight || pick.rect.y + pick.rect.height },
      createdAt: new Date().toISOString() })
    const admission = chipSink.add({ ...chip, image: null })
    setPointNotice(admission.added ? t("studio.artifacts.pointAdded", { element: chip.label })
      : t(admission.reason === "full" ? "studio.artifacts.pointFull" : "studio.artifacts.pointDuplicate"))
  }

  const load = useCallback(async (signal?: AbortSignal) => {
    const before = revision.current
    const query = new URLSearchParams({ expectedWorkspaceId: workspaceId, pageId: doc.pageId, threads: "1" })
    const response = await readStudioPage(workspaceId, query, signal)
    const body = await pageResult(response)
    // A refresh started before an acknowledged write must not erase the new pin.
    if (before !== revision.current || signal?.aborted) return
    const rows = readThreadList(body, doc.pageId, response.status)
    if (!rows) throw Error()
    setThreads(rows)
  }, [workspaceId, doc.pageId])

  useEffect(() => {
    const controller = new AbortController()
    load(controller.signal).catch(cause => { if (!controller.signal.aborted) setActivity(current => ({ ...current, issue: pageFailureKey(cause, "studio.artifacts.commentError") })) })
    return () => controller.abort()
  }, [load, doc.version, refreshKey])

  const placed = useMemo(() => elements ? placePageThreads(threads, { version: doc.version, elements }) : null, [threads, elements, doc.version])
  const active = threads.find(thread => thread.id === selected)
  const picks = draft?.picks, draftVersion = draft?.version
  const targets = useMemo(() => picks && draftVersion ? commentTargets(picks, draftVersion)
    : active?.additionalAnchors?.length ? [active, ...active.additionalAnchors] : [], [picks, draftVersion, active])
  const locations = useMemo(() => locateTargets(targets, elements, doc.version), [targets, elements, doc.version])
  const draftLost = !!draft && draft.version !== doc.version && !!elements && locations.length < targets.length
  const unsent = placed && send ? unsentOpenPageThreads(placed) : []

  useEffect(() => {
    const pins = placed?.placed.map(({ thread, element }) => ({ id: thread.id, element })) ?? []
    control.current?.locate([...locations.map(({ id, element }) => ({ id, element })), ...pins])
  }, [placed, locations])

  const toolRef = useRef<PageTool>("interact")
  useEffect(() => {
    toolRef.current = tool
    control.current?.edit(tool === "edit")
    control.current?.comment((tool === "comment" && !region) || tool === "edit" || tool === "point")
    setPointNotice(null)
    control.current?.snapshot()
  }, [tool, region])
  // A newer version closes the tool, never a comment that is being written; an older one shows no box: comments go only on the newest.
  useEffect(() => { if (!drafting.current) selectTool(startComment?"comment":"interact") }, [doc.version, selectTool,startComment])

  const onControl = useCallback((next: PageFrameControl | null) => {
    control.current = next
    if (controlRef) controlRef.current = next
    setElements(null)
    setMarks([])
    if (next) { next.edit(toolRef.current === "edit"); next.snapshot(); next.comment(["comment","edit","point"].includes(toolRef.current)) }
  }, [controlRef])

  const onCommentEvent = useCallback((event: PageFrameCommentEvent) => {
    if ("snapshot" in event) setElements(event.snapshot)
    else if ("marks" in event) setMarks(event.marks)
    else if ("commentExit" in event) { if(toolRef.current==="interact") exitFrame?.(); else selectTool("interact") }
    // A pick, forged or real, only opens the box for the person to write in.
    else if ("pick" in event && toolRef.current === "comment") {
      const expected = pendingArea.current
      pendingArea.current = null
      if (event.pick.html.startsWith("<!--cv-region ") && (!expected || !event.pick.html.startsWith(expected))) return
      setView({ panel: "canvas", hidden: false })
      if (!writing.current) setDraft(old => togglePageTarget(old, event.pick, doc.version))
    } else if ("pick" in event && toolRef.current === "edit") setPick(event.pick)
    else if ("pick" in event && toolRef.current === "point" && !event.pick.html.startsWith("<!--cv-region ")) pointRef.current(event.pick)
  }, [selectTool,exitFrame,doc.version])

  async function act(request: Record<string, unknown>) {
    setActivity(current => ({ ...current, issue: null }))
    const response = await postStudioPage({
      action: "pageThread", expectedWorkspaceId: workspaceId, pageId: doc.pageId, request,
    })
    const body = await pageResult(response)
    const updated = readPageThreads(body.threads, doc.pageId)
    if (!isThreadActionReceipt(body, doc.pageId, request, updated, response.status)) throw Error()
    revision.current++
    setThreads(updated)
    return updated
  }
  async function run(fn: () => Promise<unknown>) {
    if (writing.current) return
    writing.current = true
    setActivity({ busy: true, issue: null })
    try { await fn() }
    catch (cause) { setActivity({ busy: false, issue: pageFailureKey(cause, "studio.artifacts.commentError") }) }
    finally {
      writing.current = false
      setActivity(current => ({ ...current, busy: false }))
    }
  }

  const addComment = (withAgent: boolean) => run(async () => {
    const [first, ...additionalAnchors] = targets
    if (!draft || !first || !draft.text.trim()) return
    const threadId = newId()
    const updated = await act({ action: "create", threadId, commentId: newId(), tag: first.tag, text: draft.text.trim(), anchor: first.anchor,
      ...(additionalAnchors.length ? { additionalAnchors } : {}) })
    const created = updated.find(thread => thread.id === threadId)
    if (!created) throw Error()
    choose(threadId)
    control.current?.snapshot()
    if (withAgent) await deliver([created])
  })

  const sendThreads = (chosen: readonly PageThread[]) => run(() => deliver(chosen))
  async function deliver(chosen: readonly PageThread[]) {
    if (!send || !chosen.length || !conversationId) return
    const prepare = openPageTurn(workspaceId, conversationId)
    let version = doc.version
    if (prepare) {
      try {
        const info = await prepare()
        if (info.pageId === doc.pageId) version = info.version
      } catch { refuse(); return }
    }
    const chips = chosen.map(thread => ({ threadId: thread.id, pageId: doc.pageId, version, tag: thread.tag, anchor: thread.anchor, additionalAnchors: thread.additionalAnchors,
      comment: latestPageCommentText(thread.comments.filter(c => c.author === "person").map(c => c.text).join("\n")) }))
    // Nothing is sent and nothing is marked: the person reads the text in the message box and presses Send.
    if (compose) { compose(buildCodevalanchePageCommentDraft(chips)); return }
    for (const turn of buildCodevalanchePageCommentTurns(chips)) {
      const files = await capture(version, chosen, turn.threadIds)
      if (!files) { refuse(); return }
      const verdict = await send(turn.prompt, files.length ? files : undefined).catch(() => false as const)
      // Refused by the conversation (busy, stopped): nothing was sent, nothing is marked.
      if (!verdict || !verdict.accepted) { refuse(); return }
      const turnId = verdict.turnId && SAFE_ID.test(verdict.turnId) ? verdict.turnId : newId()
      if (SAFE_ID.test(conversationId)) await act({ action: "markSent", threadIds: turn.threadIds, conversationId, turnId })
    }
  }

  const time = (at: string) => new Date(at).toLocaleTimeString(translator.formattingLocale, { hour: "2-digit", minute: "2-digit" })
  const openCount = threads.filter(thread => thread.status === "open").length
  const margin = (openCount > 0 || !!selected) && !hidden && tool !== "arrange" && tool !== "edit" && !frameSize && !mobile && roomForMargin
  const canSend = Boolean(send && conversationId)
  const area = draft?.picks[0]
  const isLost = (thread: PageThread | undefined) => !!thread && !!placed?.lost.includes(thread)
  const frameTop = frameBox.current?.querySelector("iframe")?.offsetTop ?? 0
  const choose = (id: string | null) => {
    if (id) {
      setDraft(null)
      setView({ panel: { thread: id }, hidden: false })
    } else {
      setView(view => typeof view.panel === "object" ? { ...view, panel: "canvas" } : view)
    }
  }
  const visible = threads.filter(thread => thread.status === panel)
  const toggleLabel = t(hidden ? "studio.artifacts.showComments" : "studio.artifacts.hideComments")

  function threadRow(thread: PageThread) {
    const where = thread.anchor.htmlExcerpt.startsWith("<!--cv-region ") ? t("studio.artifacts.area") : thread.anchor.quote ?? thread.anchor.elementText ?? thread.tag
    const reply = replies[thread.id] ?? ""
    const open = thread.status === "open"
    const remove = !busy && <Button size="unstyled" variant="unstyled" aria-label={t("studio.artifacts.deleteThread")} title={t("studio.artifacts.deleteThread")}
      className="ui-hover-surface grid size-7 place-items-center rounded-cv-control text-[var(--ui-text-muted)]"
      onClick={() => void run(async () => { await act({ action: "delete", threadId: thread.id }); choose(null) })}><Trash2 className="size-4" /></Button>
    const saveReply = (withAgent: boolean) => void run(async () => {
      const updated = await act({ action: "reply", threadId: thread.id, commentId: newId(), text: reply.trim() })
      setReplies(all => ({ ...all, [thread.id]: "" }))
      const changed = updated.find(row => row.id === thread.id)
      if (withAgent && changed) await deliver([changed])
    })
    return <div key={thread.id} data-testid="page-thread" data-thread-id={thread.id}
      className="flex flex-col gap-3 p-3 text-platform-caption text-[var(--ui-text-primary)]">
      <div className="flex items-center gap-1 text-[var(--ui-text-muted)]">
        <span className="me-1 font-semibold tabular-nums text-[var(--ui-brand-accent)]">#{threads.indexOf(thread) + 1}</span>
        <span className="me-auto truncate" title={where}>{where}</span>
        {latest && !busy && <Button size="unstyled" variant="unstyled"
          className="ui-hover-surface inline-flex h-6 shrink-0 items-center gap-1 rounded-cv-control px-1"
          onClick={() => void run(() => act({ action: open ? "resolve" : "reopen", threadId: thread.id }))}>
          {open ? <Check className="size-4" /> : <RotateCcw className="size-4" />}
          {t(open ? "studio.artifacts.resolve" : "studio.artifacts.reopen")}</Button>}
        <Button size="unstyled" variant="unstyled" className="ui-hover-surface grid size-6 shrink-0 place-items-center rounded-cv-control"
          aria-label={t("studio.core.close")} data-testid="page-thread-close" onClick={() => choose(null)}><X className="size-4" /></Button>
      </div>
      {thread.comments.map(comment => <p key={comment.id} className="whitespace-pre-wrap text-platform-body [overflow-wrap:anywhere]">
        <span className="me-1 rounded-cv-control bg-[var(--ui-bg-muted)] px-1.5 py-0.5 text-platform-caption font-semibold">{comment.author === "person" ? t("studio.artifacts.you") : artifactAgentLabel(comment.agentLabel) ?? t("studio.browserAgent.agent")}</span> {comment.text}
      </p>)}
      {(isLost(thread) || (!!elements && locations.length < targets.length)) && <p className="text-[var(--ui-text-muted)]">{t("studio.artifacts.commentsLost")}</p>}
      {thread.sent && <p role="status" className="text-[var(--ui-text-muted)]">{t("studio.artifacts.sentToAgent", { time: time(thread.sent.at) })}</p>}
      {!open && <p className="text-[var(--ui-text-muted)]">{t("studio.artifacts.resolved")}</p>}
      {latest && <>
        {open ? <CodevalancheStudioPageCommentComposer key={thread.comments.length}
          agent={agent} text={reply} canSend={canSend} composeOnly={!!compose} busy={busy} add={saveReply}
          setText={text => setReplies(all => ({ ...all, [thread.id]: text }))}>
          {remove}
        </CodevalancheStudioPageCommentComposer> : remove}
        {!busy && open && !reply.trim() && canSend && !thread.sent &&
          <Button size="unstyled" variant="unstyled" className="inline-flex h-7 max-w-full items-center gap-1 self-end rounded-cv-panel bg-[var(--ui-text-primary)] px-2.5 font-medium text-[var(--ui-bg-surface)] hover:opacity-85"
            aria-label={t("studio.artifacts.sendToAgent")} onClick={() => void sendThreads([thread])}>
            <span aria-hidden>@</span><span className="truncate">{[t(compose ? "studio.artifacts.agentDraft" : "studio.artifacts.sendToAgent"), agent].filter(Boolean).join(" · ")}</span></Button>}
      </>}
    </div>
  }

  return <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--ui-bg-muted)]">
    {latest && <CodevalancheStudioPageEditor key={doc.version + "/" + (doc.recovered?.requestId ?? "")} conversationId={conversationId} workspaceId={workspaceId} doc={doc} control={control} tool={tool}
      endInline={target=>setPick(current=>current===target?{...target,inline:false}:current)}
      onFrameSource={setFrameSource} clearPick={()=>setPick(null)} commentAt={target=>{selectTool("comment");setDraft({picks:[target],text:"",version:doc.version})}}
      canvas={frameBox} frameTop={frameTop} select={selectTool} pick={pick} openCount={openCount} region={region} toggleRegion={() => { setDraft(null); setView(view => ({ ...view, panel: view.panel === "region" ? "canvas" : "region" })) }}
      onDraft={onDraft} onSaved={onSaved} conflict={conflict} share={share} canPoint={!!chipSink && !!conversationId} pointNotice={pointNotice}
      side={frameSize || mobile ? undefined : sideBox} source={frameSource}>
      {threads.length > 0 && <Button size="icon" variant="ghost" data-testid="page-thread-index" aria-expanded={list}
        aria-label={t("studio.artifacts.comments")} title={t("studio.artifacts.comments")}
        onClick={() => { setView({ hidden, panel: list ? "canvas" : openCount ? "open" : "resolved" }) }}><List /></Button>}
      {!busy && unsent.length > 1 && conversationId ? <Button size="sm" variant="ghost" onClick={() => void sendThreads(unsent)}>{t("studio.artifacts.sendAll", { count: unsent.length })}</Button> : null}
    </CodevalancheStudioPageEditor>}
    {issue && issue !== "refused" ? <Banner tone="danger">{t(issue)}</Banner> : null}
    {issue === "refused" ? <Banner tone="warning">{t("studio.artifacts.sendRefused")}</Banner> : null}
    <div ref={row} className="flex min-h-0 min-w-0 flex-1">
    <div className={frameSize ? "flex min-h-0 min-w-0 flex-1 overflow-auto p-3" : "flex min-h-0 min-w-0 flex-1 flex-col"}>
    <div style={frameSize ? { width: frameSize.width, height: frameSize.height, flex: "none", margin: "auto" } : undefined} ref={frameBox} onFocusCapture={event => {
      if (event.target instanceof HTMLIFrameElement) choose(null)
    }} data-testid="page-canvas" className={`${frameSize ? "rounded-cv-control shadow-sm ring-1 ring-[var(--ui-border-subtle)]" : ""} relative flex min-h-0 w-full flex-1 flex-col overflow-hidden bg-[var(--ui-bg-page)] ${mobile ? "mx-auto my-2 cv-page-mobile overflow-hidden rounded-cv-surface ring-1 ring-[var(--ui-border-subtle)]" : ""}`}>
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <CodevalancheStudioPageFrame key={doc.pageId} title={doc.title} source={latest ? frameSource : doc.source} onOpenPageLink={onOpenPageLink}
        onCommentEvent={onCommentEvent} onControl={onControl} />
      {commenting && region && <CodevalancheStudioPageRegion top={frameTop} cancel={closePanel}
        onPick={rect => {
          pendingArea.current = `<!--cv-region ${rect.x} ${rect.y} ${rect.width} ${rect.height} `
          control.current?.comment(true); control.current?.region(rect); closePanel()
        }} />}
      {threads.length > 0 && tool !== "arrange" && tool !== "edit" && !hidden && !region && <CodevalancheStudioPagePins threads={threads} marks={marks} selected={active?.id ?? null}
        choose={choose} frameTop={frameTop} showAreas={commenting} popover={!margin || isLost(active)}>
        {active && threadRow(active)}
      </CodevalancheStudioPagePins>}
      {area && draft?.version === doc.version && regionPick(area) && <DraftOutline draft={{ pick: area }} frameTop={frameTop} />}
      {!regionPick(area) && locations.map(({ id, number }) => {
        const pick = marks.find(mark => mark.id === id)
        return pick && <DraftOutline key={id} draft={{ pick, number }} frameTop={frameTop} />
      })}
      </div>
      {latest && conversationId && !draft && !region && (tool === "interact" || tool === "point") &&
        <CodevalancheStudioPageAskBar targets={[{ key: "page", address: pageAddress(doc.pageId, doc.version) }]} targetName={doc.title}
          send={send} compose={compose} workingKey={doc.version} />}
      {draft && <div className="cv-page-thread-list shrink-0 overflow-auto p-2">
        <div className="mx-auto max-w-xl rounded-cv-surface bg-[var(--ui-bg-surface)] shadow-md ring-1 ring-[var(--ui-border-subtle)]">
          <CodevalancheStudioPageCommentComposer picks={draft.picks} lost={draftLost} agent={agent} text={draft.text} canSend={canSend} composeOnly={!!compose} busy={busy}
            setText={text => setDraft(old => old && { ...old, text })} cancel={() => setDraft(null)} add={checked => void addComment(checked)} />
        </div>
      </div>}
    </div>
    </div>
    {margin && <div className="relative w-64 shrink-0 overflow-hidden bg-[var(--ui-bg-muted)]">
      <CodevalancheStudioPageMargin threads={threads} marks={marks} frameTop={frameTop} version={doc.version} selected={active?.id ?? null}
        choose={choose} canvas={frameBox.current}>{active && threadRow(active)}</CodevalancheStudioPageMargin>
    </div>}
    <div ref={sideBox} className="flex min-h-0 shrink-0" />
    </div>
    {commenting && list && threads.length > 0 && <div className="cv-page-thread-list min-h-0 overflow-auto border-t border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] px-2 pb-2 text-platform-caption" data-testid="page-thread-list">
      <div className="sticky top-0 flex items-center gap-1 bg-[var(--ui-bg-surface)] py-1">
        {[false, true].map(resolved => <Button key={String(resolved)} variant="unstyled" size="unstyled"
          className="h-7 rounded-cv-control px-2 text-[var(--ui-text-muted)] aria-pressed:bg-[var(--ui-bg-muted)] aria-pressed:text-[var(--ui-text-primary)]"
          aria-pressed={showResolved === resolved} onClick={() => setView({ hidden, panel: resolved ? "resolved" : "open" })}>
          {t(resolved ? "studio.artifacts.resolved" : "studio.artifacts.openThreads")} · {resolved ? threads.length - openCount : openCount}
        </Button>)}
        <Button className="ms-auto" size="icon" variant="ghost" title={toggleLabel} aria-label={toggleLabel} onClick={() => setView(view => ({ ...view, hidden: !view.hidden }))}>{hidden ? <EyeOff /> : <Eye />}</Button>
        <Button size="icon" variant="ghost" aria-label={t("studio.core.close")} onClick={closePanel}><X /></Button>
      </div>
      {visible.length === 0 && <p className="p-2 text-[var(--ui-text-muted)]">{t(showResolved ? "studio.artifacts.commentsEmpty" : "studio.artifacts.allResolved")}</p>}
      {visible.map(thread => {
        const element = placed?.placed.find(row => row.thread.id === thread.id)?.element
        return <Button key={thread.id} variant="unstyled" size="unstyled" className="ui-hover-surface flex min-h-9 w-full items-center justify-start gap-2 rounded-cv-control px-2 text-start"
          onClick={() => {
            choose(thread.id)
            if (placed && element !== undefined) control.current?.locate(placed.placed.map(row => ({ id: row.thread.id, element: row.element })), element)
          }}>
          <span className="font-semibold tabular-nums text-[var(--ui-brand-accent)]">#{threads.indexOf(thread) + 1}</span>
          <span className="truncate">{thread.comments[0]?.text}</span>
          {placed && element === undefined && <span className="truncate text-[var(--ui-text-muted)]">{t("studio.artifacts.commentsLost")}</span>}
        </Button>
      })}
    </div>}
  </div>
}
