"use client"

import { useState, type ReactNode } from "react"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { vitrinaConversationCopy } from "@/lib/localization/codevalancheVitrinaConversationCopy"
import { ProviderQuestionRow } from "../../_components/CodevalancheResponseTimelineProviderQuestionRow"
import { ApprovalRow, LiveRow } from "../../_components/CodevalancheResponseTimelineRunRows"
import { CodevalancheStudioAssistantVideoFilePlayer } from "../../_components/CodevalancheStudioAssistantVideoFilePlayer"
import { CodevalancheStudioAssistantAudioPlayer } from "../../_components/CodevalancheStudioAssistantAudioPlayer"
import { CodevalancheStudioVisualDockPanel, StudioVisualDockProvider } from "../../_components/CodevalancheStudioVisualDock"
import { AssistantMessageBody } from "../../_components/CodevalancheStudioChatMessageBody"
import { CodevalancheStudioConversationRowView, type ConversationRowPresentation } from "../../_components/CodevalancheStudioConversationRowView"
import { buildApprovalPart, buildCodevalancheResponseTimelineParts } from "../../_components/codevalancheResponseTimelineModel"
import { CODEVALANCHE_STUDIO_UI_STATE_RUN_CASES } from "../../_components/containers/codevalancheStudioUiStateOverrideRunCases"
import { CodevalancheVitrinaConversationTools } from "./CodevalancheVitrinaConversationTools"

const SECTION_ID = "conversation-components"

const question = CODEVALANCHE_STUDIO_UI_STATE_RUN_CASES.find(({ caseId }) => caseId === "question-multi")?.projection?.pendingUserQuestion
// A question the harness asked without words (ZCode): the card words it in the reader's language.
const unwordedQuestion = question && {
  ...question,
  requestId: `${question.requestId}-unworded`,
  questions: [{
    id: "question_1", prompt: "", promptCode: "unworded" as const, multiSelect: false, allowOther: true,
    options: (question.questions.find(({ multiSelect }) => !multiSelect) ?? question.questions[0]!).options,
  }],
}
const approvalCase = CODEVALANCHE_STUDIO_UI_STATE_RUN_CASES.find(({ caseId }) => caseId === "approval-write")
const failedCase = CODEVALANCHE_STUDIO_UI_STATE_RUN_CASES.find(({ caseId }) => caseId === "failed")

type Copy = ReturnType<typeof vitrinaConversationCopy>
export type VitrinaConversationMedia = { video: string; before: string; after: string }
type TaskSample = {
  id: string
  title: string
  provider: ConversationRowPresentation["agentDriverId"]
  status: NonNullable<ConversationRowPresentation["projectCard"]>["status"]
  signal: ConversationRowPresentation["signal"]
}

const tasks: readonly TaskSample[] = [
  { id: "vitrina-idle", title: "Studio smoke test · first saved message", provider: "codex", status: "idle", signal: null },
  { id: "vitrina-working", title: "Checkout · verify the two layouts", provider: "anthropic", status: "working", signal: { kind: "working" } },
  { id: "vitrina-waiting", title: "Installer · choose target platforms", provider: "anthropic", status: "waiting", signal: { kind: "asks" } },
  { id: "vitrina-error", title: "Preview · generate export", provider: "anthropic", status: "error", signal: null },
]

const sampleWarning = "The payment flow still needs a test in the release build."
const response = [
  "### Checkout v2",
  "The updated checkout puts the order summary before the payment options.",
  "",
  "### Verification",
  "The preview below shows the layout of the order summary.",
  "",
  "> [!WARNING]",
  `> ${sampleWarning}`,
  "",
  "### Order summary",
  "```html",
  '<section style="max-width:28rem;margin:1rem auto;padding:1rem;border:1px solid currentColor;border-radius:.5rem">',
  "  <h2>Order summary</h2>",
  "  <p>Canvas bag · Quantity 1</p>",
  "  <strong>€24.00</strong>",
  "</section>",
  "```",
].join("\n")

function SampleDecision({ id, copy, children }: {
  id: string
  copy: Copy
  children: (record: () => void) => ReactNode
}) {
  const [recorded, setRecorded] = useState(false)
  return (
    <div data-testid={id} className="grid min-w-0 gap-2">
      {recorded ? (
        <div className="flex flex-wrap items-center gap-2">
          <span role="status" className="text-platform-caption text-[var(--cv-fg-secondary)]">{copy.received}</span>
          <Button variant="outline" size="sm" onClick={() => setRecorded(false)}>{copy.reset}</Button>
        </div>
      ) : children(() => setRecorded(true))}
    </div>
  )
}

export function CodevalancheConversationGallery({ copy, media }: { copy: Copy; media?: VitrinaConversationMedia }) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const [selected, setSelected] = useState(tasks[0]!.id)
  const approval = buildApprovalPart(approvalCase?.projection?.pendingApproval ?? null, null)
  const failed = buildCodevalancheResponseTimelineParts({
    projection: failedCase?.projection ?? null,
    runHistory: [],
    isRunningAgent: false,
    runningMode: "chat",
    runningStatusLabel: "",
    runningElapsedMs: 0,
    showLiveStatus: true,
    runningReviewCompare: null,
    workspaceRevisionNotice: null,
  }).find(part => part.kind === "live")
  const audio = translator.locale === "ro" ? "listen-ro.webm" : "listen-en.webm"
  const body = media ? [
    response, "", "```compare", "title: Checkout",
    `before: ${media.before} | Checkout v1`, `after: ${media.after} | Checkout v2`, "```",
  ].join("\n") : response

  return (
    <section id={SECTION_ID} aria-labelledby="conversation-components-title" className="grid scroll-mt-[var(--cv-space-8)] gap-4">
      <header className="grid gap-1">
        <h2 id="conversation-components-title" className="text-platform-title font-semibold">{copy.title}</h2>
        <p className="text-platform-caption text-[var(--cv-fg-muted)]">{copy.note}</p>
      </header>
      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[17rem_minmax(0,1fr)]">
        <div className="cv-studio-sidebar rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--codevalanche-studio-sidebar-bg)]">
          <div className="cv-sb grid min-w-0 gap-2 p-3">
            <h3 className="text-platform-label font-semibold">{t("studio.core.tasks")}</h3>
            {tasks.map(task => <CodevalancheStudioConversationRowView key={task.id} presentation={{
              conversation: { id: task.id, title: task.title },
              href: `#${SECTION_ID}`,
              tabIndex: 0,
              isActive: task.id === selected,
              isRouteActive: task.id === selected,
              agentDriverId: task.provider,
              signal: task.signal,
              projectCard: { status: task.status, place: { kind: "branch", full: "main" } },
              onClick: event => { event.preventDefault(); setSelected(task.id) },
            }} />)}
          </div>
        </div>
        <div className="grid min-w-0 gap-3">
          <Banner tone="warning" title={t("studio.message.alert.warning")}>{sampleWarning}</Banner>
          {question && <SampleDecision id="vitrina-question" copy={copy}>
            {record => <ProviderQuestionRow question={question} isSubmitting={false} onSubmit={record} onCancel={record} />}
          </SampleDecision>}
          {unwordedQuestion && <SampleDecision id="vitrina-question-unworded" copy={copy}>
            {record => <ProviderQuestionRow question={unwordedQuestion} isSubmitting={false} onSubmit={record} onCancel={record} />}
          </SampleDecision>}
          {approval && <SampleDecision id="vitrina-approval" copy={copy}>
            {record => <ApprovalRow part={approval} pendingAction={null} onRunAction={(_key, action) => { void action() }} onApproveOnce={record} onDeny={record} />}
          </SampleDecision>}
          {failed && <Card className="grid p-3" id="vitrina-failed-run" data-testid="vitrina-failed-run" data-vitrina-example="LiveRow">
            <h3 className="sr-only" data-vitrina-example-title>{failed.label}</h3>
            <LiveRow part={failed} providerDriverId={null} />
          </Card>}
        </div>
      </div>
      <StudioVisualDockProvider>
        <div className="flex min-w-0 flex-col items-start gap-4 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] p-3 xl:flex-row">
          <div className="grid w-full min-w-0 flex-1 gap-4">
            <div data-testid="vitrina-response" className="min-w-0">
              <AssistantMessageBody
                messageId="vitrina-assistant"
                body={body}
                workspaceId=""
                conversationId={null}
                statusPresentation={{ status: null, label: "", description: "" }}
              />
            </div>
            {media && <div className="grid min-w-0 grid-cols-1 items-start gap-3 lg:grid-cols-2">
              <CodevalancheStudioAssistantVideoFilePlayer file={{ url: media.video, fileName: "checkout.webm", host: "" }} title="checkout.webm" />
              <CodevalancheStudioAssistantAudioPlayer url={`/voice-samples/${audio}`} title={audio} />
            </div>}
          </div>
          <CodevalancheStudioVisualDockPanel />
        </div>
      </StudioVisualDockProvider>
      <CodevalancheVitrinaConversationTools />
    </section>
  )
}
