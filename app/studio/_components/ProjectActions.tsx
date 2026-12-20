"use client"

import { useEffect, useRef, useState, type RefObject } from "react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { loadCodevalancheAgentRunSteps, useCodevalancheAgentRunSteps } from "./codevalancheAgentRunStepsStore"
import { appendWorkRequest, workChecks } from "./workChecks"
import { ProjectCommands } from "./ProjectCommands"

export type ProjectActionTarget = {
  scope: string
  workspaceId?: string
  name: string
  latestId?: string | null
  form?: RefObject<HTMLFormElement | null>
  editor: RefObject<HTMLTextAreaElement | null>
  change: (text: string) => void
  focus: (offset: number) => void
}

export function ProjectActions(input: ProjectActionTarget & { onClose: () => void }) {
  const { t } = useCodevalancheStudioLocalization()
  const [failed, setFailed] = useState(false)
  const sending = useRef(false)
  const actions = ["start", "test", "release"] as const
  return <Dialog open onOpenChange={open => { if (!open) input.onClose() }}>
    <DialogContent closeLabel={t("studio.core.close")} className="max-h-[85dvh] overflow-y-auto sm:max-w-lg" data-testid="project-actions">
      <DialogHeader>
        <DialogTitle className="break-words">{input.name}</DialogTitle>
        <DialogDescription className="sr-only">{t("studio.projectActions.title")}</DialogDescription>
      </DialogHeader>
      {input.workspaceId ? <ProjectCommands key={`commands:${input.scope}`} workspaceId={input.workspaceId}
        scope={input.scope} editor={input.editor} /> : null}
      <div className="grid gap-2">
        <strong className="text-platform-body">{t("studio.projectCommands.agent")}</strong>
        <p className="text-platform-caption text-[var(--cv-fg-secondary)]">{t("studio.projectActions.draft")}</p>
        {actions.map(action => {
          const request = t(`studio.projectActions.${action}`)
          return <div key={action} className="flex flex-wrap items-center gap-1">
            <Button type="button" variant="outline" data-testid={`project-action-${action}`}
            className="h-auto min-w-40 flex-1 justify-start whitespace-normal py-3 text-left" onClick={() => {
              const editor = input.editor.current
              let offset = editor?.value.length ?? 0
              if (!appendWorkRequest(editor, text => { offset = text.length; input.change(text) }, request)) {
                setFailed(true)
                return
              }
              input.onClose()
              if (editor?.isConnected && input.editor.current === editor) input.focus(offset)
            }}>{request}</Button>
            {input.form ? <Button type="button" variant="ghost" size="sm" data-testid={`send-action-${action}`}
              onClick={() => {
                const editor = input.editor.current, form = input.form?.current
                if (sending.current) return
                if (!form?.isConnected || !editor?.isConnected || editor.form !== form || editor.value !== "" ||
                    editor.disabled || editor.readOnly || (editor.maxLength >= 0 && request.length > editor.maxLength)) {
                  setFailed(true)
                  return
                }
                sending.current = true
                // The normal form keeps validation, account and command permission checks.
                editor.value = request
                input.change(request)
                if (input.form?.current === form && input.editor.current === editor && editor.value === request) form.requestSubmit()
                input.onClose()
              }}>{t("studio.projectActions.send")}</Button> : null}
          </div>
        })}
      </div>
      {input.latestId ? <LastTestCommands runId={input.latestId} /> : null}
      {failed ? <p role="alert">{t("studio.workReview.unavailable")}</p> : null}
    </DialogContent>
  </Dialog>
}

function LastTestCommands({ runId }: { runId: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const view = useCodevalancheAgentRunSteps(runId)
  useEffect(() => { void loadCodevalancheAgentRunSteps(runId, { runOver:true }) }, [runId])
  const result = workChecks(runId,view.nativeSettlement ?? view.snapshot)
  if (!result?.checks.length) return null
  return <section className="max-h-36 overflow-y-auto text-platform-caption">
    <strong>{t("studio.projectActions.latest")}</strong>
    {result.incomplete ? <p>{t("studio.workReview.incomplete")}</p> : null}
    {result.checks.map((row,i) => <p key={i}><code dir="ltr">{row.runner}</code> · {
      t(row.outcome === "failed" ? "studio.steps.status.failed" : row.outcome === "done" ? "studio.workReview.exitOk" : "studio.steps.status.inconclusive")
    }</p>)}
  </section>
}
