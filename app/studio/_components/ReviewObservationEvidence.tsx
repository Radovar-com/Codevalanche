"use client"

import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { fetchCodevalancheAgentRunSteps } from "@/lib/agent/codevalancheAgentRunStepsClient"
import { codevalancheRouteFetchWithin } from "@/lib/client-runtime/codevalancheRouteRequest"
import type { CodevalancheWorkspaceConversationEntry as Entry } from "@/lib/codevalanche/workspace/schemas/delivery"
import { isTurnPath } from "@/lib/contracts/workspace/agentTurnChanges"
import { runState, statePolicy } from "../../../lib/agent/codevalanchePassiveReads.ts"
import { invalidRunId } from "../../../lib/agent/codevalancheRunRecoveryRead.ts"
import { agentMessageRoutes } from "@/lib/generated/contracts/agent-message"
import { codevalancheWorkspaceFileStatusRequests } from "@/lib/generated/contracts/workspace-routes"
import { formatCodevalancheStudioDateTime, translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { readTurnProof } from "./agentTurnJournalClient"
import type { ReviewEvidenceRenderer } from "./codevalancheStudioChangedFilesCardProps"
import { readWorkspaceFileProbe } from "./codevalancheStudioWorkspaceRequest.ts"
import { parseCodevalancheStudioFileWatchStatus } from "./containers/useCodevalancheStudioFileWatcher"
import { subscribeCodevalancheStudioWorkspaceFilesChanged } from "./codevalancheStudioWorkspaceFilesEvent"
import { reviewCommands, workChecks } from "./workChecks"
import { checkVersion } from "./workProof"

const request = codevalancheRouteFetchWithin()
const digest = /^[a-f0-9]{64}$/u
type Target = Parameters<ReviewEvidenceRenderer>[0]
type FollowUp = { runId: string; version: string }

async function runInScope(scope: string, runId: string, signal: AbortSignal): Promise<boolean> {
  if (invalidRunId(runId)) return false
  const route = agentMessageRoutes["runs.read"]
  const response = await codevalancheRouteFetchWithin(statePolicy.deadlines.review.value)(route.path(runId), {
    signal, cache: "no-store", method: route.method,
  })
  const workspace = runState(response.ok, await response.json(), runId)?.workspace
  return Boolean(!signal.aborted && workspace?.id && workspace.conversationId
    && JSON.stringify([workspace.id, workspace.conversationId]) === scope)
}

// A newer read or a closed panel invalidates any late answer.
function observeProof(workspace: string, read: (signal: AbortSignal) => void) {
  let active: AbortController | undefined
  function check() {
    active?.abort()
    active = new AbortController()
    read(active.signal)
  }
  check()
  const unsubscribe = subscribeCodevalancheStudioWorkspaceFilesChanged(id => { if (!id || id === workspace) check() })
  window.addEventListener("focus",check)
  return () => { active?.abort(); unsubscribe(); window.removeEventListener("focus",check) }
}

// A later reply mentioning a basename is not a continuation of this edit.
// Only the next recorded change of this path can supply a direct before image.
function nextChange(entries: Entry[], conversation: string, target: Target): FollowUp | null {
  const at = Date.parse(target.createdAt)
  if (!Number.isFinite(at) || !target.afterSha256 || !digest.test(target.afterSha256)) return null
  const later = entries.filter(entry => entry.kind === "agent" && entry.relatedId !== target.runId
    && (!entry.origin || entry.origin.taskId === conversation) && Date.parse(entry.createdAt) > at
    && entry.changedPaths.includes(target.path)).sort((a,b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
  const first = later[0]
  if (!first?.relatedId || (later[1] && Date.parse(first.createdAt) === Date.parse(later[1].createdAt))) return null
  const files = first.changedFileDiffs.filter(file => file.path === target.path)
  const file = files[0]
  if (files.length !== 1 || file.beforeSha256 !== target.afterSha256 || !file.afterSha256
    || !digest.test(file.afterSha256) || !file.diffSha256 || !digest.test(file.diffSha256)) return null
  return { runId: first.relatedId, version: file.afterSha256 }
}

export function reviewEvidenceFor(workspace: string, conversation: string | null | undefined,
  report: { workspaceId: string; entries: Entry[] } | null | undefined, source: Entry): ReviewEvidenceRenderer | undefined {
  if (!workspace || !conversation || report?.workspaceId !== workspace || source.kind !== "agent"
    || !source.relatedId || (source.origin && source.origin.taskId !== conversation)) return
  return target => {
    if (source.relatedId !== target.runId || !isTurnPath(target.path) || !digest.test(target.diffSha256)) return null
    return <ReviewEvidence key={JSON.stringify([workspace, conversation, target])} render={() => {
      const later = Date.parse(source.createdAt) <= Date.parse(target.createdAt)
        ? nextChange(report.entries, conversation, target) : null
      return <Reading key={JSON.stringify(later)} workspace={workspace} conversation={conversation} target={target} later={later} />
    }} />
  }
}

function ReviewEvidence({render}: {render: () => React.ReactNode}) {
  const [open,setOpen] = useState(false)
  return <div data-review-evidence="" className="mt-1 grid min-w-0 gap-1">
    <Button size="sm" type="button" variant="ghost" className="justify-self-start" aria-expanded={open}
      onClick={() => setOpen(!open)}>{t("studio.observation.followUp")}</Button>
    {open ? render() : null}
  </div>
}

type Props = { workspace: string; conversation: string; target: Target; later: FollowUp | null }
async function readEvidence({workspace,conversation,target,later}: Props, signal: AbortSignal) {
  if (!later) return null
  const {runId,version} = later
  if (!await runInScope(JSON.stringify([workspace,conversation]),runId,signal)) return null
  const { path } = codevalancheWorkspaceFileStatusRequests.GET(workspace)
  const [proof, response, steps] = await Promise.all([
    readTurnProof(workspace,conversation,runId,signal),
    request(path + "?path=" + encodeURIComponent(target.path), {signal,cache:"no-store"}),
    fetchCodevalancheAgentRunSteps(runId, (url,init) => request(url,{...init,signal})),
  ])
  const file = response.ok ? readWorkspaceFileProbe(await response.json(), target.path) : null
  const probe = parseCodevalancheStudioFileWatchStatus(file?.probe)
  if (probe?.state === "absent" || (probe?.sha256 && probe.sha256 !== version) || proof?.current === false) return "changed"
  if (probe?.state !== "present" || probe.sha256 !== version || !proof?.current || proof.modifiedMs === null
    || proof.createdAtMs <= Date.parse(target.createdAt) || !steps.ok || workChecks(runId, steps.snapshot)?.incomplete !== false) return null
  const command = reviewCommands(runId,steps.snapshot)?.at(-1)
  if (!command || command.step.background || command.outcome === "inconclusive" || command.step.exitCode == null) return null
  const {runner,position,step,outcome} = command
  const started = Date.parse(step.startedAt ?? "")
  const state = checkVersion(steps.snapshot,proof,position,started)
  return state === "current" ? {runner,position,outcome,started} : state
}

function Reading(anchor: Props) {
  // The key includes the whole anchor. Ignore identical parent renders so
  // streaming a different reply cannot trigger another proof request.
  const [props] = useState(anchor)
  const {target,later,workspace} = props
  const [result,setResult] = useState<Awaited<ReturnType<typeof readEvidence>>>()
  useEffect(() => {
    if (!later) return
    return observeProof(workspace, signal => {
      setResult(undefined)
      void readEvidence(props,signal).catch(() => null).then(value => {
        if (!signal.aborted) setResult(value)
      })
    })
  }, [later,workspace,props])
  return <div className="grid gap-1" aria-live="polite">
      <code className="break-all" dir="ltr">{target.path} · {target.afterSha256?.slice(0,12) ?? target.diffSha256.slice(0,12)}
        {later && result ? " → " + later.version.slice(0,12) : null}</code>
      {!later || result === null ? <span>{t("studio.observation.unavailable")}</span> :
        result === undefined ? t("studio.core.loading") : result === "changed" ?
        <Banner tone="warning">{t("studio.workProof.changed")}</Banner> : result === "unconfirmed" ?
        <Banner tone="warning">{t("studio.workProof.unconfirmed")}</Banner> : <>
          <span>{t("studio.observation.scope")}</span>
          <span><code dir="ltr">#{result.position+1} {result.runner}</code>
            {" · "}{t(result.outcome === "failed" ? "studio.steps.status.failed" : "studio.workReview.exitOk")}{" · "}{formatCodevalancheStudioDateTime(result.started)}</span>
        </>}
  </div>
}
