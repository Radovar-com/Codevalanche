"use client"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { useCodevalancheSubagentTranscript } from "./codevalancheSubagentTranscriptStore"

export function SubagentTranscriptDetail(input: {
  runId: string | null
  childId: string
  running: boolean
  task?: string | null
  result?: string | null
}) {
  const { transcript, loadState } = useCodevalancheSubagentTranscript(input.runId, input.childId, { watching: input.running })
  const task = transcript?.prompt || input.task
  const report = transcript?.report || input.result
  const steps = transcript?.steps
  const empty = !task && !report && !steps?.steps.length && !transcript?.progress
  if (empty) {
    return (
      <p role="status" className="ms-6 my-1 px-2 py-1 text-platform-caption text-[var(--cv-fg-muted)]">
        {studioT(loadState === "error" ? "studio.steps.loadFailed"
          : loadState === "missing" || !input.runId ? "studio.core.subagentNoRecord" : !transcript ? "studio.steps.loading"
            : input.running ? "studio.core.subagentNothingYet" : "studio.core.subagentNothingToShow")}
      </p>
    )
  }
  const prose = "max-h-48 overflow-auto whitespace-pre-wrap break-words leading-normal"
  return (
    <div data-testid="codevalanche-agent-run-subagent-detail" className="ms-6 my-1 min-w-0 space-y-1 px-2 py-1 text-platform-caption text-[var(--cv-fg)]">
      {task ? <>
        <p className="font-medium text-[var(--cv-fg-muted)]">{studioT("studio.steps.subagent.task")}</p>
        <p className={prose}>{task}</p>
      </> : null}
      {steps?.omittedStepCount ? <p>{studioT("studio.steps.omittedSteps", { count: steps.omittedStepCount })}</p> : null}
      {steps?.steps.length ? (
        <ol className="max-h-64 space-y-1 overflow-y-auto border-s border-[var(--cv-border-subtle)] ps-2" aria-label={studioT("studio.steps.listLabel")}>
          {steps.steps.map(step => (
            <li key={step.id} className="flex items-start gap-2">
              <span className="min-w-0 flex-1 break-words">{step.label}</span>
              <span className="shrink-0 text-[var(--cv-fg-muted)]">
                {studioT(step.status === "running" ? "studio.steps.status.running"
                  : step.status === "failed" ? "studio.steps.status.failed"
                    : step.status === "stopped" ? "studio.steps.status.stopped" : "studio.steps.status.done")}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      {transcript?.progress ? <p className={prose}>{transcript.progress}</p> : null}
      {report ? <>
        <p className="font-medium text-[var(--cv-fg-muted)]">{studioT("studio.steps.subagent.result")}</p>
        <p className={prose}>{report}</p>
      </> : null}
    </div>
  )
}
