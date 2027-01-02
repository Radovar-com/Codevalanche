"use client"

import { useMemo, useState, type ReactNode } from "react"
import { Check, Sparkles, X } from "@/components/ui/icons"

import { Spinner } from "@/app/_components/Spinner"
import { Button } from "@/components/ui/button"
import { CheckboxIndicator } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { RadioIndicator } from "@/components/ui/radio-indicator"
import { handleSegmentKeyDown } from "@/components/ui/segmented-control"
import { StepProgress } from "@/components/ui/step-progress"
import { useCompactDecisionCards } from "@/components/ui/decision-surface"
import type {
  CodevalancheAgentUserQuestionAnswers,
  CodevalancheAgentUserQuestionProjection,
} from "@/lib/agent/codevalancheAgentWireTypes"
import { TIMELINE_ROW_ICON_CLASS, TimelineButton, TimelineSurface } from "./CodevalancheResponseTimelinePrimitives"
import { CodevalancheRecommendedOptionLabel } from "./CodevalancheRecommendedOptionLabel"
import { CHAT_META_CLASS } from "@/lib/ui/conversation-styles"
import { readCodevalancheUserQuestionPrompt } from "./codevalancheUserQuestionPrompt"
import { useStudioRequestDraft } from "./codevalancheStudioRequestDrafts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization" // Lot G — G1 (UI-05)

export function ProviderQuestionRow(input: {
  question: CodevalancheAgentUserQuestionProjection
  isSubmitting: boolean
  onSubmit: (answers: CodevalancheAgentUserQuestionAnswers) => void | Promise<void>
  /** Absent where the place asks only for the answer (the left bar's DECISIONS): no Cancel is drawn. */
  onCancel?: () => void | Promise<void>
  /** An additional action, such as dismissing the Coordinator's question. */
  secondaryAction?: ReactNode
  /** One question at a time, "Next" between them and "Continue" at the end (SPEC-DECISIONS §3). */
  stepped?: boolean
  /** The enclosing decision card uses this single question as its heading. */
  promptInHeading?: boolean
  /** Keeps the unsent answer while the row is off screen. */
  draftKey?: string
}) {
  const compact = useCompactDecisionCards()
  const [answers, setAnswers] = useStudioRequestDraft<CodevalancheAgentUserQuestionAnswers>(input.draftKey, () => ({}), input.isSubmitting)
  const [step, setStep] = useState(0)
  const answered = (questionId: string) => Boolean(answers[questionId]?.selectedOptionIds?.length || answers[questionId]?.freeText?.trim())
  const complete = useMemo(() => input.question.questions.every((question) => {
    const answer = answers[question.id]
    return Boolean(answer?.selectedOptionIds?.length || answer?.freeText?.trim())
  }), [answers, input.question.questions])
  const lastStep = input.question.questions.length - 1
  const currentStep = Math.min(step, Math.max(0, lastStep))
  const shownQuestions = input.stepped ? input.question.questions.slice(currentStep, currentStep + 1) : input.question.questions
  const onLastStep = !input.stepped || currentStep >= lastStep
  const currentAnswered = !input.stepped || !!shownQuestions[0] && answered(shownQuestions[0].id)
  const answeredCount = input.question.questions.filter((q) => answered(q.id)).length
  const totalCount = input.question.questions.length
  const showContinue = onLastStep && (complete || input.isSubmitting)
  const showNext = !onLastStep && currentAnswered
  const showBack = Boolean(input.stepped && currentStep > 0 && !input.isSubmitting)
  // Enter in "Other answer" goes on, as the button beside it would.
  const advance = () => {
    if (input.isSubmitting) return
    if (!onLastStep) { if (currentAnswered) setStep(value => Math.min(lastStep, value + 1)); return }
    if (complete) void input.onSubmit(answers)
  }

  function toggleOption(questionId: string, optionId: string, multiSelect: boolean) {
    setAnswers((current) => {
      const selected = current[questionId]?.selectedOptionIds || []
      const nextSelected = multiSelect
        ? selected.includes(optionId) ? selected.filter((id) => id !== optionId) : [...selected, optionId]
        : [optionId]
      return {
        ...current,
        [questionId]: {
          ...current[questionId],
          selectedOptionIds: nextSelected,
          ...(multiSelect ? {} : { freeText: "" }),
        },
      }
    })
  }

  return (
    <TimelineSurface tone="waiting" stacked>
      <div className="min-w-0 flex-1">
        {compact ? null : <div className="flex items-start gap-2">
          <span aria-hidden className={`${TIMELINE_ROW_ICON_CLASS} text-[var(--codevalanche-teal)]`}><Sparkles /></span>
          <p className="cv-decision-subtitle font-semibold text-[var(--cv-fg)]">{studioT("studio.runCard.question.title")}</p>
        </div>}
        {input.stepped && totalCount > 1 ? (
          <div className="mt-2 flex items-center justify-between gap-2">
            <StepProgress
              ariaLabel={studioT("studio.runCard.question.title")}
              onSelect={(id) => {
                if (input.isSubmitting) return
                const index = input.question.questions.findIndex((q) => q.id === id)
                if (index >= 0) setStep(index)
              }}
              steps={input.question.questions.map((q, index) => ({
                id: q.id,
                label: q.header || readCodevalancheUserQuestionPrompt(q),
                state: index === currentStep ? "current" : answered(q.id) ? "done" : "upcoming",
              }))}
            />
            <span className={`${CHAT_META_CLASS} tabular-nums`}>{currentStep + 1} / {totalCount}</span>
          </div>
        ) : null}
        <div className="cv-decision-form mt-3 space-y-4">
          {shownQuestions.map((question) => (
            <div key={question.id} className="cv-decision-fields space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                {question.header ? <p className={`${CHAT_META_CLASS} font-semibold ${compact ? "" : "uppercase"}`}>{question.header}</p> : <span />}
                {question.options.length ? <span className={`${CHAT_META_CLASS} text-[var(--cv-fg-muted)]`} data-testid="provider-question-selection-mode">
                  {studioT(question.multiSelect ? "studio.runCard.question.selectAll" : "studio.runCard.question.pickOne")}
                </span> : null}
              </div>
              {input.promptInHeading ? null : <p className="cv-decision-subtitle font-medium text-[var(--cv-fg)]">{readCodevalancheUserQuestionPrompt(question)}</p>}
              <div className="grid gap-2"
                role={question.multiSelect ? undefined : "radiogroup"}
                aria-label={question.multiSelect ? undefined : readCodevalancheUserQuestionPrompt(question)}
                onKeyDown={question.multiSelect ? undefined : handleSegmentKeyDown}>
                {question.options.map((option, index) => {
                  const selected = answers[question.id]?.selectedOptionIds?.includes(option.id) === true
                  return (
                    <Button
                      variant="native"
                      size="unstyled"
                      key={option.id}
                      type="button"
                      role={question.multiSelect ? "checkbox" : "radio"}
                      aria-checked={selected}
                      data-segment={question.multiSelect ? undefined : ""}
                      tabIndex={question.multiSelect ? undefined : (selected || (index === 0 && !answers[question.id]?.selectedOptionIds?.length) ? 0 : -1)}
                      disabled={input.isSubmitting}
                      onClick={() => toggleOption(question.id, option.id, question.multiSelect)}
                      className={[
                        "cv-decision-option flex w-full items-start gap-2 rounded-[var(--cv-radius-control)] border px-3 py-2 text-start transition-colors",
                        selected
                          ? "border-[var(--cv-accent)] bg-[color-mix(in_srgb,var(--cv-accent)_8%,var(--cv-surface))] text-[var(--cv-fg)]"
                          : "border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-[var(--cv-fg-secondary)] ui-hover-card ui-hover-surface",
                      ].join(" ")}
                    >
                      {question.multiSelect ? (
                        <CheckboxIndicator checked={selected} className="mt-[calc(var(--cv-u)*2)]" />
                      ) : (
                        <RadioIndicator checked={selected} className="mt-[calc(var(--cv-u)*2)]" />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block text-platform-caption font-medium text-[var(--cv-fg)]">
                          <CodevalancheRecommendedOptionLabel label={option.label} recommended={option.recommended} />
                        </span>
                        {option.description?.trim() ? (
                          <span className="mt-[calc(var(--cv-u)*2)] block text-platform-caption text-[var(--cv-fg-muted)]">
                            {option.description}
                          </span>
                        ) : null}
                      </span>
                    </Button>
                  )
                })}
              </div>
              {question.allowOther ? (
                <Input
                  value={answers[question.id]?.freeText || ""}
                  disabled={input.isSubmitting}
                  placeholder={studioT("studio.runCard.question.otherAnswer")}
                  data-testid="provider-question-other"
                  onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); advance() } }}
                  onChange={(event) => {
                    const nextText = event.target.value
                    setAnswers((current) => ({
                      ...current,
                      [question.id]: {
                        ...current[question.id],
                        freeText: nextText,
                        ...(!question.multiSelect && nextText.trim() ? { selectedOptionIds: [] } : {}),
                      },
                    }))
                  }}
                  className="h-8 rounded-[var(--cv-radius-control)] border-[var(--cv-border)] bg-[var(--cv-bg)] px-3 text-platform-caption text-[var(--cv-fg)] placeholder:text-[var(--cv-fg-secondary)]"
                />
              ) : null}
            </div>
          ))}
        </div>
      </div>
      <div className="cv-decision-footer flex flex-wrap items-center justify-between gap-2 border-t border-[var(--cv-border-subtle)] pt-3">
        <span className={`${CHAT_META_CLASS} tabular-nums`} data-testid="provider-question-progress">
          {totalCount > 1 ? studioT("studio.runCard.question.progress", { answered: answeredCount, total: totalCount })
            : studioT(complete ? "studio.runCard.question.ready" : "studio.runCard.question.selectToContinue")}
        </span>
        <div className="flex items-center gap-2">
          {input.onCancel ? <TimelineButton disabled={input.isSubmitting} onClick={input.onCancel}>
            <X /> {studioT("studio.runCard.question.cancelTask")}
          </TimelineButton> : null}
          {showBack ? <TimelineButton testId="provider-question-back" onClick={() => setStep(value => Math.max(0, value - 1))}>
            {studioT("studio.remaining.back")}
          </TimelineButton> : null}
          {showContinue ? <TimelineButton active={complete} testId="provider-question-continue" disabled={input.isSubmitting || !complete} busy={input.isSubmitting} onClick={() => input.onSubmit(answers)}>
            {input.isSubmitting ? <Spinner size="sm" /> : <Check />} {studioT("studio.runCard.question.continue")}
          </TimelineButton> : null}
          {showNext ? <TimelineButton active testId="provider-question-next" onClick={() => { if (!input.isSubmitting) setStep(value => Math.min(lastStep, value + 1)) }}>
            {studioT("studio.decisions.next")}
          </TimelineButton> : null}
          {input.secondaryAction}
        </div>
      </div>
    </TimelineSurface>
  )
}
