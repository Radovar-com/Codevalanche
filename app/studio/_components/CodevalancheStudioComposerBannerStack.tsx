"use client"
import dynamic from "next/dynamic"
import { CodevalancheStudioGoalCard } from "./CodevalancheStudioGoalCard"
import { CodevalancheStudioUsageLimitBanner } from "./CodevalancheStudioUsageLimitBanner"
import { CodevalancheStudioRunPlanHud } from "./CodevalancheStudioRunPlanHud"
import { CodevalancheStudioConversationTasks } from "./CodevalancheStudioConversationTasks"
import type { CodevalancheConversationTaskList } from "@/lib/agent/codevalancheConversationTasks.ts"
import { COMPOSER_RAIL_COLUMN_CLASS } from "./CodevalancheStudioChatCoordinationPanels"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import type { buildCodevalancheStudioComposerBannerStack } from "./codevalancheStudioComposerBannerStackModel"
import type { buildCodevalancheStudioRunPlanHud } from "./codevalancheStudioRunPlanHudModel"

const QueuedFollowUpPanel = dynamic(() => import("./CodevalancheStudioChatCoordinationPanels").then((module) => module.QueuedFollowUpPanel), { ssr: false })

type BannerStack = ReturnType<typeof buildCodevalancheStudioComposerBannerStack>
type BannerInput = {
  input: CodevalancheStudioChatPanelProps
  composerBannerStack: BannerStack
  hasGoalCardContent: boolean
  hasOperationalComposerBanners: boolean
  runPlanHudView: ReturnType<typeof buildCodevalancheStudioRunPlanHud>
  queueBanner: BannerStack[number] | undefined
  /** f64: the conversation's task list, when it is shown. */
  conversationTasks?: CodevalancheConversationTaskList | null
  CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS: string
}

/** The status and operational banners share one ordered, composer-adjacent rail. */
export function CodevalancheStudioComposerBannerStack(options: BannerInput) {
  const {
    input, composerBannerStack, hasGoalCardContent, hasOperationalComposerBanners,
    runPlanHudView, queueBanner, conversationTasks, CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS,
  } = options
  return (
    <div
      data-testid="codevalanche-composer-banner-stack"
      data-composer-banner-order={composerBannerStack.map((item) => item.kind).join(",")}
      className="relative z-10 shrink-0 pt-3"
    >
      {input.usageLimitWarning ? (
        <div
          data-composer-banner-kind="usage-warning"
          className={[
            CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS,
            // Always a gap, never glued: this card used to omit its bottom
            // margin whenever nothing else was stacked below it, which was
            // exactly the common case -- the card landed flush against the
            // composer (or, on the start page, flush against nothing,
            // masked only by the float bug above). A detached card reads as
            // detached only with breathing room on every side.
            "mb-2",
          ].filter(Boolean).join(" ")}
        >
          <CodevalancheStudioUsageLimitBanner
            view={input.usageLimitWarning}
            onDismiss={input.onDismissUsageLimitWarning}
          />
        </div>
      ) : null}
      {runPlanHudView.visible ? (
        <div data-composer-banner-kind="run-hud">
          <CodevalancheStudioRunPlanHud view={runPlanHudView} />
        </div>
      ) : null}
      {hasGoalCardContent ? (
        <div
          data-composer-banner-kind="goal"
          className={COMPOSER_RAIL_COLUMN_CLASS}
        >
          <CodevalancheStudioGoalCard
            activeGoal={input.activeGoal}
            goals={input.conversationGoals}
            listVisible={input.goalListVisible}
            isRunningAgent={input.isRunningAgent}
            runningElapsedMs={input.runningElapsedMs}
            nowMs={input.goalNowMs}
            pendingAction={input.goalActionPending}
            onCompleteActiveGoal={input.onCompleteActiveGoal}
            onPauseActiveGoal={input.onPauseActiveGoal}
            onResumeActiveGoal={input.onResumeActiveGoal}
            onStopActiveGoal={input.onStopActiveGoal}
          />
        </div>
      ) : null}

      {conversationTasks ? <CodevalancheStudioConversationTasks list={conversationTasks} isRunningAgent={Boolean(input.isRunningAgent)} /> : null}

      {hasOperationalComposerBanners ? (
        <div data-testid="codevalanche-composer-operational-banner-stack">
          {queueBanner ? (
            <div data-composer-banner-kind="queue">
              <QueuedFollowUpPanel
                queuedPrompts={input.queuedPrompts}
                connectedAbove={queueBanner?.connectedAbove === true}
                onRemoveQueuedPrompt={input.onRemoveQueuedPrompt}
                onMoveQueuedPrompt={input.onMoveQueuedPrompt}
                onMakeQueuedPromptNext={input.onMakeQueuedPromptNext}
                onResendQueuedSteer={input.onResendQueuedSteer}
                onDiscardQueuedSteer={input.onDiscardQueuedSteer}
                // Owner mockup (24 Oct 2026): the rows are faded bubbles in the
                // conversation; this panel only asks about an old local queue.
                listRows={false}
                onEditQueuedPrompt={input.onEditQueuedPrompt}
                onOpenQueuedPromptInSideChat={input.onOpenQueuedPromptInSideChat}
                onClearQueuedPrompts={input.onClearQueuedPrompts}
                onRetryQueuedPrompt={input.onRetryQueuedPrompt}
                queueMigrationConflict={input.queueMigrationConflict}
                onResolveQueueMigrationConflict={input.onResolveQueueMigrationConflict}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
