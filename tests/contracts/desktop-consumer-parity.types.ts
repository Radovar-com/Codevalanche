import type { z } from "zod"
import type { AgentMessageResponses } from "../../lib/agent/codevalancheAgentMessage.generated.ts"
import type { cancelCodevalancheAgentStudioRun } from "../../lib/agent/codevalancheAgentStudioClient.ts"
import type {
  CodevalancheDesktopAutomationRun,
  CodevalancheDesktopAutomationTrigger,
  CodevalancheDesktopAutomationRunDefinition,
} from "../../lib/desktop/codevalancheDesktopAutomationTypes.ts"
import type { MisfirePolicyV1, RetryStrategyV1, ScheduleSpecV1 } from "../../lib/generated/contracts/automation-delivery/types.ts"
import type { CodevalancheRemotePcsClient } from "../../lib/desktop/codevalancheRemotePcs.ts"
import type { DesktopHostArgs } from "../../lib/generated/contracts/desktop-host/index.ts"
import type {
  ProjectsAttentionItemView, ProjectsAttentionViewSchema,
} from "../../lib/projects/codevalancheProjectsAttentionView.ts"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
  ? (<T>() => T extends B ? 1 : 2) extends (<T>() => T extends A ? 1 : 2) ? true : false
  : false
type Expect<T extends true> = T
type Scheduled = Extract<CodevalancheDesktopAutomationTrigger, { type: "schedule" }>
type CancelResult = Awaited<ReturnType<typeof cancelCodevalancheAgentStudioRun>>
type Command = DesktopHostArgs<"remote_pcs_answer_approval">["request"]
type StrictRow = z.output<typeof ProjectsAttentionViewSchema>["blocks"][number]["items"][number]
type Unavailable = Extract<ProjectsAttentionItemView, { unsupported: true }>

export type DesktopConsumerParity = [
  Expect<Equal<CodevalancheDesktopAutomationRunDefinition["misfirePolicy"], MisfirePolicyV1>>,
  Expect<Equal<CodevalancheDesktopAutomationRunDefinition["retryPolicy"]["strategy"], RetryStrategyV1>>,
  Expect<Equal<Scheduled["preset"], ScheduleSpecV1["preset"]>>,
  Expect<Equal<CodevalancheDesktopAutomationRun["triggerFired"], "manual" | "schedule" | "catch_up" | "retry">>,
  Expect<Equal<CancelResult["answerKept"], AgentMessageResponses["runs.cancel"]["answerKept"]>>,
  Expect<Equal<CancelResult["queuePause"], AgentMessageResponses["runs.cancel"]["queuePause"]>>,
  Expect<Equal<Parameters<CodevalancheRemotePcsClient["answerApproval"]>, [
    Command["pcId"], Command["runId"], Command["approvalId"], Command["decision"],
  ]>>,
  Expect<Equal<ProjectsAttentionItemView["request"], StrictRow["request"]>>,
  Expect<Equal<Unavailable["request"], undefined>>,
  Expect<Equal<Omit<Unavailable, "request" | "unsupported">, Omit<StrictRow, "request">>>,
]
