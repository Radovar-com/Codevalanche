import type {CodevalancheStudioUiStateOverride} from "./codevalancheStudioUiStateOverride.ts"
import type {CodevalancheAgentStudioProjection} from "@/lib/agent/codevalancheAgentStudioProjection"
import type {CodevalancheStudioQueuedPrompt} from "../codevalancheStudioChatPanelShared"
const STEERED_MID_RUN_ID="run_uistate_steered_mid_0001"
const STALE_STEER_RUN_ID="run_uistate_stale_steer_0001"
const CURRENT_NEXT_TURN_RUN_ID="run_uistate_next_turn_0002"
export function buildCodevalancheStudioSteerUiCases(input:{baseProjection:(overrides:Partial<CodevalancheAgentStudioProjection>)=>CodevalancheAgentStudioProjection;queued:(id:string,body:string)=>CodevalancheStudioQueuedPrompt;now:()=>string}):CodevalancheStudioUiStateOverride[]{
 const {baseProjection,queued,now:NOW}=input
 return [
  {
    caseId: "steered-mid-run",
    label: "Steered mid-run",
    covers: "a prompt submitted into a live run: pending prompt + queue + running row together",
    isRunningAgent: true,
    runningStatusLabel: "Applying the steer",
    runningElapsedMs: 71_000,
    isSubmittingPrompt: true,
    pendingPrompt: "Actually, stop touching the exporter and only change the rounding helper.",
    pendingPromptCreatedAt: NOW(),
    projection: baseProjection({
      runId: STEERED_MID_RUN_ID,
      status: "running",
      proofCard: { runId: STEERED_MID_RUN_ID, status: "empty", claims: [] },
    }),
    localEntries: [
      {
        id: `desktop-run-steer:${STEERED_MID_RUN_ID}:steer-1`, role: "user", title: "You",
        body: "Actually, stop touching the exporter and only change the rounding helper.",
        createdAt: "2026-10-08T18:00:00.000Z", modelId: "codex:gpt-6-luna", runId: STEERED_MID_RUN_ID,
      },
      {
        id: `desktop-run-steer:${STEERED_MID_RUN_ID}:steer-2`, role: "user", title: "You",
        body: "Then check the invoice fixtures too.",
        createdAt: "2026-10-08T18:01:00.000Z", modelId: "codex:gpt-6-luna", runId: STEERED_MID_RUN_ID,
      },
    ],
    queuedPrompts: [queued("q1", "Then re-run the suite.")],
    followUpCapability: { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null },
    followUpSteers: [
      { runId: STEERED_MID_RUN_ID, messageId: "steer-1", state: "picked_up", sameTurn: false },
      { runId: STEERED_MID_RUN_ID, messageId: "steer-2", state: "steering", sameTurn: null },
    ],
  },
  {
    caseId: "cancel-restart-steer-receipt",
    label: "A canceled run receipt stays on its steer after restart",
    covers: "a prior picked-up receipt remains on its exact old user message, not the restarted ordinary prompt",
    isRunningAgent: true,
    runningStatusLabel: "Checking the next turn",
    runningElapsedMs: 18_000,
    pendingPrompt: "Ordinary next-turn request: check the account filter labels.",
    pendingPromptCreatedAt: NOW(),
    projection: baseProjection({
      runId: CURRENT_NEXT_TURN_RUN_ID,
      status: "running",
      proofCard: { runId: CURRENT_NEXT_TURN_RUN_ID, status: "empty", claims: [] },
    }),
    localEntries: [
      {
        id: "desktop-user-stale-run", role: "user", title: "You", body: "Read the old filter change.",
        createdAt: "2026-10-08T17:00:00.000Z", modelId: "codex:gpt-6-luna", runId: STALE_STEER_RUN_ID,
      },
      {
        id: `desktop-stopped-assistant-${STALE_STEER_RUN_ID}`, role: "assistant", title: "Codex",
        body: "The first response piece.\n\nThe response after the steer.\n\nThe run was stopped.",
        createdAt: "2026-10-08T17:00:01.000Z", modelId: "codex:gpt-6-luna", runId: STALE_STEER_RUN_ID,
        steerSegments: [{
          steerMessageId: `desktop-run-steer:${STALE_STEER_RUN_ID}:old-client-message`,
          at: "The first response piece.\n\n".length,
        }],
      },
      {
        id: `desktop-run-steer:${STALE_STEER_RUN_ID}:old-client-message`, role: "user", title: "You",
        body: "In the old run, show the active receipt under this message.",
        createdAt: "2026-10-08T17:01:00.000Z", modelId: "codex:gpt-6-luna", runId: STALE_STEER_RUN_ID,
      },
    ],
    followUpCapability: { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null },
    followUpSteers: [{
      runId: STALE_STEER_RUN_ID, messageId: "old-client-message", state: "picked_up", sameTurn: false,
    }],
  },
]
}
