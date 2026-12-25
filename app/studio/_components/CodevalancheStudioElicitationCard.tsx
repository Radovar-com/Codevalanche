"use client"

import { useState } from "react"
import { Check, ExternalLink, Plug, X } from "@/components/ui/icons"

import { BusyIndicator } from "@/components/ui/screen-states"
import { useCompactDecisionCards } from "@/components/ui/decision-surface"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import type {
  CodevalancheAgentElicitation,
  CodevalancheAgentElicitationAnswer,
  CodevalancheAgentElicitationField,
} from "@/lib/agent/codevalancheAgentWireTypes"
import {
  buildCodevalancheAgentElicitationContent,
  codevalancheAgentElicitationInitialValues,
  codevalancheAgentElicitationUrlHost,
  type CodevalancheAgentElicitationProblem,
  type CodevalancheAgentElicitationValues,
} from "@/lib/agent/codevalancheAgentElicitation"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { TimelineButton, TimelineSurface } from "./CodevalancheResponseTimelinePrimitives"
import { openInDefaultBrowser } from "./codevalancheStudioLocalLinkOpen"
import { useStudioRequestDraft } from "./codevalancheStudioRequestDrafts"

/** What a send returned that the card shows under a field (the server named it). */
export type CodevalancheStudioElicitationSendResult = void | { problem?: { field: string; rule: string } }

const INPUT_TYPE: Partial<Record<NonNullable<CodevalancheAgentElicitationField["format"]>, string>> = {
  email: "email", uri: "url", date: "date",
}

function problemText(field: CodevalancheAgentElicitationField, rule: string) {
  if (rule === "required") return studioT("studio.runCard.elicitation.required")
  if (rule === "minLength" && field.minLength !== undefined) return studioT("studio.runCard.elicitation.minLength", { count: field.minLength })
  if (rule === "maxLength" && field.maxLength !== undefined) return studioT("studio.runCard.elicitation.maxLength", { count: field.maxLength })
  if (rule === "minimum" && field.minimum !== undefined) return studioT("studio.runCard.elicitation.minimum", { value: field.minimum })
  if (rule === "maximum" && field.maximum !== undefined) return studioT("studio.runCard.elicitation.maximum", { value: field.maximum })
  return studioT("studio.runCard.elicitation.invalid")
}

/**
 * n10 V5: an MCP server's own form or link, as the Codex CLI shows it to the person: the server's
 * name and words as it wrote them, its fields, and Accept / Decline / Cancel (a link: Open link,
 * which opens it in the default browser and accepts). Nothing is answered for the owner, in any
 * mode. A form the card cannot draw offers only Decline and Cancel, and says why.
 */
export function CodevalancheStudioElicitationCard(input: {
  elicitation: CodevalancheAgentElicitation
  isSubmitting: boolean
  /**
   * Where the answer leaves after a wait with Undo (the left bar's DECISIONS), the caller opens the link
   * when it leaves, so an undone click opens nothing. Elsewhere Open link opens it at once.
   */
  opensLinkOnSend?: boolean
  /** Keeps the unsent values while the card is off screen. */
  draftKey?: string
  onAnswer: (answer: CodevalancheAgentElicitationAnswer) => CodevalancheStudioElicitationSendResult | Promise<CodevalancheStudioElicitationSendResult>
}) {
  const { elicitation } = input
  const compact = useCompactDecisionCards()
  const [values, setValues] = useStudioRequestDraft<CodevalancheAgentElicitationValues>(input.draftKey, () => codevalancheAgentElicitationInitialValues(elicitation.fields), input.isSubmitting)
  const [problem, setProblem] = useState<CodevalancheAgentElicitationProblem | { field: string; rule: string } | null>(null)
  const set = (name: string, value: string | boolean | undefined) => {
    setValues(current => ({ ...current, [name]: value }))
    if (problem?.field === name) setProblem(null)
  }
  const answer = async (value: CodevalancheAgentElicitationAnswer) => {
    if (input.isSubmitting) return
    const result = await input.onAnswer(value)
    if (result && result.problem) setProblem(result.problem)
  }
  const send = () => {
    const built = buildCodevalancheAgentElicitationContent(elicitation.fields, values)
    if (!built.ok) { setProblem(built.problem); return }
    void answer({ action: "accept", content: built.content })
  }
  const openLink = () => {
    if (!elicitation.url) return
    if (!input.opensLinkOnSend) openInDefaultBrowser(elicitation.url)
    void answer({ action: "accept" })
  }
  const form = elicitation.mode === "form" && !elicitation.unsupported
  const link = elicitation.mode === "url" && !elicitation.unsupported && !!elicitation.url
  const exitActions = <>
    <TimelineButton testId="elicitation-cancel" disabled={input.isSubmitting} onClick={() => void answer({ action: "cancel" })}>
      {studioT("studio.runCard.elicitation.cancel")}
    </TimelineButton>
    <TimelineButton testId="elicitation-decline" disabled={input.isSubmitting} onClick={() => void answer({ action: "decline" })}>
      <X className="size-[var(--cv-icon)]" /> {studioT("studio.runCard.elicitation.decline")}
    </TimelineButton>
  </>

  return (
    <TimelineSurface tone="waiting" stacked>
      <div className="min-w-0 flex-1" data-testid="elicitation-card" data-mode={elicitation.mode} data-unsupported={elicitation.unsupported ? "true" : undefined}>
        {compact ? null : <div className="flex items-center gap-2">
          <Plug className="cv-decision-inner-icon size-[var(--cv-icon)] shrink-0 text-[var(--codevalanche-teal)]" />
          <p className="cv-decision-subtitle font-semibold text-[var(--cv-fg)]" data-testid="elicitation-title">
            {studioT("studio.runCard.elicitation.title", { server: elicitation.serverName })}
          </p>
        </div>}
        {elicitation.message ? <p className="cv-decision-detail mt-2 whitespace-pre-wrap text-[var(--cv-fg-secondary)]" data-testid="elicitation-message">{elicitation.message}</p> : null}
        {link ? <p className="mt-2 text-platform-caption text-[var(--cv-fg-secondary)]" data-testid="elicitation-host">
          {studioT("studio.runCard.elicitation.linkHost", { host: codevalancheAgentElicitationUrlHost(elicitation.url!) })}
        </p> : null}
        {elicitation.unsupported ? <p className="mt-2 text-platform-caption text-[var(--cv-fg-secondary)]" data-testid="elicitation-unsupported">
          {studioT("studio.runCard.elicitation.unsupported")}
        </p> : null}
        {form && elicitation.fields.length ? <div className="cv-decision-form mt-3 space-y-3">
          {elicitation.fields.map(field => {
            const id = `elicitation-${elicitation.requestId}-${field.name}`
            const label = field.title ?? field.name
            const wrong = problem?.field === field.name ? problemText(field, problem.rule) : null
            const value = values[field.name]
            return <div key={field.name} className="cv-decision-fields space-y-2" data-testid={`elicitation-field-${field.name}`}>
              {field.type === "boolean" ? <label htmlFor={id} className="flex items-center gap-2 text-platform-label font-medium text-[var(--codevalanche-neutral-900)]">
                <Switch id={id} checked={value === true} disabled={input.isSubmitting} onCheckedChange={checked => set(field.name, checked === true)} />
                <span>{label}</span>
              </label> : <label id={`${id}-label`} htmlFor={field.type === "enum" ? undefined : id} className="block text-platform-label font-medium text-[var(--codevalanche-neutral-900)]">
                {label}{field.required ? null : <span className="ml-2 font-normal text-[var(--cv-fg-muted)]">{studioT("studio.runCard.elicitation.optional")}</span>}
              </label>}
              {field.description ? <p className="text-platform-caption text-[var(--cv-fg-secondary)]">{field.description}</p> : null}
              {field.type === "enum" ? <div className="flex flex-wrap gap-2" role="group" aria-labelledby={`${id}-label`}>
                {field.options!.map(option => {
                  const selected = value === option.value
                  return <TimelineButton key={option.value} pressed={selected} disabled={input.isSubmitting} testId={`elicitation-option-${field.name}`}
                    // A chosen option of an optional field is chosen again to clear it.
                    onClick={() => set(field.name, selected && !field.required ? undefined : option.value)}>
                    {selected ? <Check className="size-[var(--cv-icon)]" /> : null}{option.label}
                  </TimelineButton>
                })}
              </div> : field.type === "boolean" ? null : <Input id={id}
                type={field.type === "number" || field.type === "integer" ? "number" : field.format ? INPUT_TYPE[field.format] ?? "text" : "text"}
                inputMode={field.type === "integer" ? "numeric" : field.type === "number" ? "decimal" : undefined}
                step={field.type === "integer" ? 1 : field.type === "number" ? "any" : undefined}
                value={typeof value === "string" ? value : ""}
                aria-invalid={wrong ? true : undefined}
                aria-describedby={wrong ? `${id}-problem` : undefined}
                disabled={input.isSubmitting}
                onChange={event => set(field.name, event.target.value)}
                onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); send() } }}
                className="h-8 rounded-full border-[var(--cv-border)] bg-[var(--cv-bg)] px-3 text-platform-caption text-[var(--cv-fg)]"
              />}
              {wrong ? <p id={`${id}-problem`} className="text-platform-caption text-[var(--cv-danger)]" data-testid="elicitation-problem">{wrong}</p> : null}
            </div>
          })}
        </div> : null}
        {problem && !elicitation.fields.some(field => field.name === problem.field)
          ? <p className="mt-2 text-platform-caption text-[var(--cv-danger)]" data-testid="elicitation-problem">{studioT("studio.runCard.elicitation.invalid")}</p> : null}
      </div>
      <div className="cv-decision-footer flex flex-wrap justify-end gap-2 border-t border-[var(--cv-border-subtle)] pt-3">
        {!compact && exitActions}
        {form ? <TimelineButton active testId="elicitation-send" disabled={input.isSubmitting} busy={input.isSubmitting} onClick={send}>
          {input.isSubmitting ? <BusyIndicator size="sm" decorative /> : <Check className="size-[var(--cv-icon)]" />} {studioT("studio.runCard.elicitation.send")}
        </TimelineButton> : null}
        {link ? <TimelineButton active testId="elicitation-open-link" disabled={input.isSubmitting} busy={input.isSubmitting} onClick={openLink}>
          {input.isSubmitting ? <BusyIndicator size="sm" decorative /> : <ExternalLink className="size-[var(--cv-icon)]" />} {studioT("studio.runCard.elicitation.openLink")}
        </TimelineButton> : null}
        {compact && exitActions}
      </div>
    </TimelineSurface>
  )
}
