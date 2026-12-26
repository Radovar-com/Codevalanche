"use client"
import { ErrorNotice, Clock, GitMerge, RotateCcw, Warning } from "@/components/ui/icons"
import { Banner, type BannerTone } from "@/components/ui/banner"
import { DecisionButton, useCompactDecisionCards } from "@/components/ui/decision-surface"
import { cn } from "@/lib/utils"
import { EventLine, type EventLineTone } from "@/components/ui/event-line"
import { CodevalancheStudioDecisionCard } from "./CodevalancheStudioDecisionCard"
import { CODEVALANCHE_STUDIO_MERGE_REVIEW, useCodevalancheStudioMergeSeen, type MergeCardShown } from "./codevalancheStudioMergeSeen"
import type { MergeCardAction, MergeCardSpec, MergeCardText } from "./codevalancheStudioMergeCardModel"

const ICONS = { merge: GitMerge, held: Warning, wait: Clock, failed: ErrorNotice, undo: RotateCcw } as const
type Translate = (key: string, values?: Record<string, string | number>) => string

export function translateCodevalancheStudioMergeCardText(t: Translate, text: MergeCardText): string {
  return t(text.key, text.keys ? { ...text.values, ...Object.fromEntries(Object.entries(text.keys).map(([name, key]) => [name, t(key)])) } : text.values)
}

/**
 * n10 U1a: one merge card or line (`codevalancheStudioMergeCard`), drawn with the request cards'
 * own pieces (U1a.1): a decision card when it asks the owner something, an EventLine when
 * it says what happened. Every button is shown only when the engine offers that action (no disabled
 * controls); `onAction` sends it and the parent shows the result.
 */
export function CodevalancheStudioMergeCard(input: {
  spec: MergeCardSpec
  t: Translate
  onAction: (action: MergeCardAction) => void
  busy?: boolean
  /** Replaces the card's sentences after a refused action (the engine's own reason, in words). */
  failure?: string | null
  /** The undo's refusal keeps the 1.1.69.2 test id. */
  failureTestId?: string
  testId?: string
  state?: string
  className?: string
  id?: string
  /** Whose merge this is and the version it shows: a card whose content changed under the owner's eyes asks them to look again. */
  shown?: MergeCardShown
}) {
  const { t } = input
  const { spec, look, reviewed } = useCodevalancheStudioMergeSeen(input.spec, input.state, input.shown)
  const failure = look ? null : input.failure
  const compact = useCompactDecisionCards()
  const say = (text: MergeCardText) => translateCodevalancheStudioMergeCardText(t, text)
  const Icon = ICONS[spec.icon]
  const buttons = spec.actions.map(action =>
    <DecisionButton key={action.taskAction} variant={spec.form === "line" ? "outline" : action.primary ? "default" : "outline"}
      data-testid={action.taskAction === "merge_undo" ? "agent-merge-undo" : "merge-card-action"} data-action={action.taskAction} aria-busy={input.busy || undefined}
      onClick={event => {
        // "Review" gives its place to the merge buttons: the second half of a double click is not a yes to them.
        if (event.detail > 1) return
        if (action.taskAction === CODEVALANCHE_STUDIO_MERGE_REVIEW) reviewed()
        else input.onAction(action)
      }}>{t(action.label)}</DecisionButton>)
  if (spec.form === "line") {
    const tone: EventLineTone = spec.tone === "info" ? "neutral" : spec.tone
    return <EventLine id={input.id} data-testid={input.testId ?? "merge-card"} data-form="line" data-state={spec.key} data-merge={input.state} tone={failure ? "warning" : tone} icon={<Icon />} className={input.className}
      action={buttons.length ? <span className="inline-flex flex-wrap items-center gap-2">{buttons}</span> : undefined}>
      {failure ? <span role="alert" data-testid={input.failureTestId ?? "merge-card-failure"}>{failure}</span> : [...spec.lead ?? [], ...spec.lines].map(say).join(" ")}
    </EventLine>
  }
  const tone: BannerTone = spec.tone === "merge" ? "info" : spec.tone
  const attributes = { id: input.id, "data-testid": input.testId ?? "merge-card", "data-form": "card", "data-state": spec.key, "data-merge": input.state }
  const body = <Banner {...(compact ? attributes : { role: "presentation" })} tone={tone} icon={null}
    className={cn("cv-decision-banner", compact && input.className)} action={buttons.length ? <>{buttons}</> : undefined}>
    {failure ? <span data-testid={input.failureTestId ?? "merge-card-failure"}>{failure}</span> : <>
      {(spec.lead ?? []).map(line => <span key={line.key} className="block" data-testid="merge-card-line">{say(line)}</span>)}
      {spec.files.length ? <ul className="cv-sb-decision-members" data-testid="merge-card-files">
        {spec.files.map(file => <li key={file.path} data-testid="merge-card-file"><span dir="ltr" className="font-mono">{file.path}</span>{file.why ? ` · ${t(file.why)}` : null}</li>)}
      </ul> : null}
      {spec.diffs?.map(diff => <section key={diff.path} data-testid="merge-conflict-preview" className="my-2 min-w-0">
        <bdi className="font-mono text-platform-caption">{diff.path}</bdi>
        {diff.unavailable ? <p>{t("studio.coordinator.remote.conflictUnavailable")}</p>
          : <pre dir="ltr" className="cv-decision-code max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border border-[var(--cv-border)] p-2 text-platform-caption">{diff.text}</pre>}
        {diff.remaining > 0 ? <p className="text-platform-caption">{t("studio.coordinator.remote.moreLines", { count: diff.remaining })}</p> : null}
      </section>)}
      {spec.lines.map(line => <span key={line.key} className="block" data-testid="merge-card-line">{say(line)}</span>)}
    </>}
  </Banner>
  if (compact) return body
  const waiting = t("studio.core.runningQuestionPending")
  return <CodevalancheStudioDecisionCard {...attributes} placement="conversation" className={input.className}
    role={tone === "warning" || tone === "danger" ? "alert" : "status"} data-tone={tone}
    title={spec.title ? say(spec.title) : waiting} waiting={spec.title ? waiting : undefined} icon={<GitMerge />}>
    {body}
  </CodevalancheStudioDecisionCard>
}
