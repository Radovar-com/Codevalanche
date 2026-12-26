"use client"

import { PR_BODY_UTF16 } from "../../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { showToast } from "@/components/ui/toast"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheStudioKeptGitText } from "./useCodevalancheStudioKeptGitText.ts"
import { readCodevalancheStudioPullRequestFileStatsResponse } from "./codevalancheStudioPullRequestReadClient.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import {
  buildCodevalancheStudioPullRequestLineCommentRequest,
  buildCodevalancheStudioPullRequestMergeRequest,
  CODEVALANCHE_STUDIO_PULL_REQUEST_MERGE_METHOD_KEYS,
  CODEVALANCHE_STUDIO_PULL_REQUEST_MERGE_METHODS,
  readCodevalancheStudioPullRequestChangedPaths,
  readCodevalancheStudioPullRequestLineComment,
  readCodevalancheStudioPullRequestMergeRefusal,
  resolveCodevalancheStudioPullRequestMergeMethod,
  type CodevalancheStudioPullRequestLineCommentDraft,
  type CodevalancheStudioPullRequestMergeMethod,
} from "./codevalancheStudioPullRequestActionsModel.ts"

async function send(request: { url: string; init: RequestInit }): Promise<boolean> {
  try {
    const response = await requestCodevalancheRoute(request.url, request.init)
    const payload = await response.json().catch(() => null) as { ok?: unknown } | null
    return response.ok && payload?.ok === true
  } catch {
    return false
  }
}

async function sendMerge(request: { url: string; init: RequestInit }): Promise<{ ok: boolean; syncedDefaultBranch: string | null }> {
  try {
    const response = await requestCodevalancheRoute(request.url, request.init)
    const payload = await response.json().catch(() => null) as {
      ok?: unknown
      localSync?: { defaultBranch?: unknown; synced?: unknown } | null
    } | null
    const ok = response.ok && payload?.ok === true
    const syncedDefaultBranch = ok && payload?.localSync?.synced === true && typeof payload.localSync.defaultBranch === "string"
      ? payload.localSync.defaultBranch
      : null
    return { ok, syncedDefaultBranch }
  } catch {
    return { ok: false, syncedDefaultBranch: null }
  }
}

/** f30b ("Merge #N"): merge an open pull request from the panel, with the method picked. */
export function CodevalancheStudioPullRequestMergeAction(props: {
  readonly workspaceId: string
  readonly number: number
  /** The commit of the pull request as it is shown beside this button. */
  readonly headSha: string
  readonly settingsMethod: string | null
  readonly onMerged: (info?: { syncedDefaultBranch: string | null }) => void
  readonly onRefused: () => void
}) {
  const [method, setMethod] = useState<CodevalancheStudioPullRequestMergeMethod>(() => resolveCodevalancheStudioPullRequestMergeMethod(props.settingsMethod))
  const [busy, setBusy] = useState(false)
  async function merge() {
    setBusy(true)
    const result = await sendMerge(buildCodevalancheStudioPullRequestMergeRequest(props.workspaceId, props.number, method, props.headSha))
    const refusal = result.ok ? null : await readCodevalancheStudioPullRequestMergeRefusal(props.workspaceId, props.number, props.headSha)
    setBusy(false)
    const doneMessage = result.syncedDefaultBranch
      ? `${studioT("studio.git.merge.done", { number: props.number })} (${studioT("studio.git.convPr.branchUpdated", { branch: result.syncedDefaultBranch })})`
      : studioT("studio.git.merge.done", { number: props.number })
    showToast(refusal ? { kind: "error", message: studioT(refusal) } : { kind: "success", message: doneMessage })
    if (refusal) props.onRefused()
    else props.onMerged({ syncedDefaultBranch: result.syncedDefaultBranch })
  }
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="git-pull-request-merge">
      {busy ? <span className="text-xs text-muted-foreground" role="status">{studioT("studio.git.merge.merging")}</span> : <>
        <Button variant="default" size="sm" type="button" data-testid="git-pull-request-merge-button" onClick={() => void merge()}>
          {studioT("studio.git.merge.button", { number: props.number })}
        </Button>
        <Select value={method} onValueChange={(value) => setMethod(value as CodevalancheStudioPullRequestMergeMethod)}>
          <SelectTrigger aria-label={studioT("studio.git.merge.method")} className="h-8 w-auto min-w-[10rem]" data-testid="git-pull-request-merge-method">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CODEVALANCHE_STUDIO_PULL_REQUEST_MERGE_METHODS.map((value) => (
              <SelectItem key={value} value={value}>{studioT(CODEVALANCHE_STUDIO_PULL_REQUEST_MERGE_METHOD_KEYS[value])}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </>}
    </div>
  )
}

/** `headSha` is the commit its line was typed for. */
type KeptLineComment = CodevalancheStudioPullRequestLineCommentDraft & { readonly headSha: string }

/** f30b: one inline review comment on a changed line, from the panel (GitHub shows it on the line). */
export function CodevalancheStudioPullRequestLineComment(props: {
  readonly workspaceId: string
  readonly number: number
  readonly baseSha: string
  readonly headSha: string
  readonly onCommented: () => void
}) {
  const [open, setOpen] = useState(false)
  const [paths, setPaths] = useState<string[] | null>(null)
  const { text: kept, keep, forget, sending: busy, track } = useCodevalancheStudioKeptGitText<KeptLineComment>(props.workspaceId, `line-comment:${props.number}`)
  // The first file is offered only for a comment begun here: one that comes back keeps its own file, or none.
  const [begunHere, setBegunHere] = useState(false)
  const offered = begunHere ? paths?.[0] ?? "" : ""
  const path = !kept?.path ? offered : paths?.length === 0 || paths?.includes(kept.path) ? kept.path : ""
  // A line that comes back on another commit can name other code: the person types it again.
  const [lineHolds, setLineHolds] = useState(kept?.headSha === props.headSha)
  const line = lineHolds ? kept?.line ?? "" : ""
  const body = kept?.body ?? ""
  function change(part: Partial<CodevalancheStudioPullRequestLineCommentDraft>) {
    if (part.line !== undefined) setLineHolds(true)
    keep(current => ({ line: "", body: "", ...current, path: current?.path || path, ...part,
      headSha: part.line === undefined && current ? current.headSha : props.headSha }))
  }
  async function start() {
    setOpen(true)
    if (!kept) setBegunHere(true)
    try {
      const response = await readCodevalancheStudioPullRequestFileStatsResponse({ workspaceId: props.workspaceId, number: props.number, baseSha: props.baseSha, headSha: props.headSha })
      setPaths(readCodevalancheStudioPullRequestChangedPaths(await response.json().catch(() => null)))
    } catch {
      setPaths([])
    }
  }
  async function submit() {
    const comment = readCodevalancheStudioPullRequestLineComment({ path, line, body })
    if (!comment) return
    const ok = await track(send(buildCodevalancheStudioPullRequestLineCommentRequest(props.workspaceId, props.number, props.headSha, comment))
      .then(sent => { if (sent) forget(kept); return sent }))
    showToast(ok ? { kind: "success", message: studioT("studio.git.lineComment.sent") } : { kind: "error", message: studioT("studio.git.lineComment.failed") })
    if (!ok) return
    setOpen(false)
    props.onCommented()
  }
  if (!open) {
    return <Button variant="outline" size="sm" type="button" data-testid="git-pull-request-line-comment-open" onClick={() => void start()}>{studioT("studio.git.lineComment.open")}</Button>
  }
  const ready = readCodevalancheStudioPullRequestLineComment({ path, line, body }) !== null
  return (
    <div className="space-y-2" data-testid="git-pull-request-line-comment">
      {paths === null ? <p className="text-xs text-muted-foreground" role="status">{studioT("studio.git.lineComment.loadingFiles")}</p> : paths.length > 0 ? (
        <Select value={path} onValueChange={(value) => { if (value) change({ path: value }) }}>
          <SelectTrigger aria-label={studioT("studio.git.lineComment.file")} className="w-full" data-testid="git-pull-request-line-comment-file">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {paths.map((value) => <SelectItem key={value} value={value}>{value}</SelectItem>)}
          </SelectContent>
        </Select>
      ) : (
        <Input aria-label={studioT("studio.git.lineComment.file")} placeholder={studioT("studio.git.lineComment.file")} value={path} onChange={(event) => change({ path: event.target.value })} data-testid="git-pull-request-line-comment-path" />
      )}
      <Input aria-label={studioT("studio.git.lineComment.line")} placeholder={studioT("studio.git.lineComment.line")} inputMode="numeric" value={line}
        onChange={(event) => change({ line: event.target.value })} data-testid="git-pull-request-line-comment-line" />
      <Textarea aria-label={studioT("studio.git.lineComment.text")} placeholder={studioT("studio.git.lineComment.text")} rows={2} maxLength={PR_BODY_UTF16} value={body}
        onChange={(event) => change({ body: event.target.value })} data-testid="git-pull-request-line-comment-text" />
      <div className="flex flex-wrap gap-2">
        {busy ? <span className="text-xs text-muted-foreground" role="status">{studioT("studio.git.lineComment.sending")}</span> : <>
          {ready ? <Button variant="default" size="sm" type="button" data-testid="git-pull-request-line-comment-send" onClick={() => void submit()}>{studioT("studio.git.lineComment.send")}</Button> : null}
          <Button variant="ghost" size="sm" type="button" onClick={() => setOpen(false)}>{studioT("studio.core.cancel")}</Button>
        </>}
      </div>
    </div>
  )
}
