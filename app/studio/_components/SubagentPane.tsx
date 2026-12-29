"use client"

import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { ArrowLeft, ChevronRight } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { useNowMs } from "@/hooks/useNowMs"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheStudioPaneHeader, CodevalancheStudioPaneTitle } from "./CodevalancheStudioPaneChrome"
import { CodevalancheStudioSideChatFrame } from "./CodevalancheStudioSideChatFrame"
import { AgentDot, useSubagentGroups } from "./CodevalancheSubagentGroupRow"
import { formatCodevalancheSubagentDuration, layoutCodevalancheSubagentSection, type CodevalancheSubagentView } from "./codevalancheSubagentPresentation"
import { SubagentPaneContext, type Pane, type SubagentRow } from "./SubagentPaneContext"
import { SubagentConversation } from "./SubagentConversation"

export function SubagentPane({controls}: {controls: ReactNode}) {
  const pane = useContext(SubagentPaneContext)
  if (!pane?.selected) return null
  return <Agents key={pane.selected.part.runId ?? pane.selected.part.id} pane={pane} selected={pane.selected} controls={controls} />
}

function Agents({pane, selected, controls}: {pane: Pane; selected: SubagentRow; controls: ReactNode}) {
  const read = () => pane.rows.current(selected)
  const {part, parentEnded} = useSyncExternalStore(pane.rows.subscribe, read, read)
  const [child, select] = useState<string | null>(null)
  const now = useNowMs(1000, { enabled: !child && part.activities.some(activity => activity.status === "working") })
  const groups = useSubagentGroups(part, now, true, parentEnded)
  const agent = groups.ordered.find(view => view.childId === child)
  const previous = useRef<string | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (agent) back.current?.focus({preventScroll: true})
    else {
      const buttons = list.current?.querySelectorAll<HTMLButtonElement>("[data-agent-id]")
      const target = buttons && ([...buttons].find(row => row.dataset.agentId === previous.current) ?? buttons[0])
      target?.focus({preventScroll: true})
    }
    previous.current = child
  }, [child, agent?.childId])

  const backButton = <Button ref={back} type="button" size="icon-sm" variant="ghost"
    aria-label={studioT("studio.remaining.back")} onClick={() => select(null)} data-testid="codevalanche-subagent-back">
    <ArrowLeft aria-hidden className="rtl:rotate-180" />
  </Button>
  return (
    <CodevalancheStudioSideChatFrame testId="codevalanche-subagent-pane" onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      if (agent) select(null)
      else pane.close()
    }}>
      {agent ? <SubagentConversation key={agent.childId} pane={pane} runId={part.runId ?? null}
        view={agent} parentEnded={parentEnded} controls={controls} back={backButton} /> : <>
        <CodevalancheStudioPaneHeader controls={controls}>
          <CodevalancheStudioPaneTitle>{studioT("studio.subagents.title")}</CodevalancheStudioPaneTitle>
        </CodevalancheStudioPaneHeader>
        <div ref={list} className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
          {[groups.active, groups.done].map((views, index) => !views.length ? null : (
            <section key={index} className="space-y-2">
              <h3 className="text-platform-caption font-medium text-[var(--cv-fg-muted)]">
                {studioT(index === 0 ? "studio.core.subagentWorking" : "studio.core.subagentFinished")}
              </h3>
              {layoutCodevalancheSubagentSection(views).map(({view, depth}) => (
                <div key={view.childId} className={depth ? "ms-4" : undefined}>
                  <AgentRow view={view} select={select} />
                </div>
              ))}
            </section>
          ))}
        </div>
      </>}
    </CodevalancheStudioSideChatFrame>
  )
}

function AgentRow({view, select}: {view: CodevalancheSubagentView; select: (id: string) => void}) {
  const duration = formatCodevalancheSubagentDuration(view.elapsedMs)
  const progress = view.status === "failed" ? studioT("studio.core.subagentFailed")
    : view.status === "stopped" ? studioT("studio.core.subagentStopped")
      : view.status === "working" ? view.detail || view.role || studioT("studio.core.subagentWorking")
        : studioT("studio.core.subagentFinished")
  return (
    <Button type="button" variant="native" size="unstyled" data-agent-id={view.childId}
      data-testid={"codevalanche-subagent-tree-row-" + view.childId} onClick={() => select(view.childId)}
      className="ui-hover-card flex w-full items-center gap-3 rounded-cv-panel border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 py-2.5 text-start">
      <AgentDot status={view.status} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-platform-body font-medium text-[var(--cv-fg)]"><bdi>{view.label}</bdi></span>
        <span className="flex items-center gap-1 text-platform-caption text-[var(--cv-fg-muted)]">
          <bdi className="truncate" title={progress}>{progress}</bdi>
          {duration ? <span className="shrink-0 tabular-nums">· <bdi>{duration}</bdi></span> : null}
        </span>
      </span>
      <ChevronRight className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)] rtl:rotate-180" aria-hidden />
    </Button>
  )
}
