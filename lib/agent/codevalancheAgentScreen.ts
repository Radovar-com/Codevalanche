// Import screen data through this module so even a single-file consumer
// loads the concrete agent types. All bindings are erased by TypeScript.
export type { AgentScreenData } from "../generated/contracts/agent-screen/index.ts"

declare module "../generated/contracts/agent-screen/index.ts" {
  interface AgentScreenSources {
    messages: import("./codevalancheAgentMessage.generated.ts").AgentMessageResponses
    snapshot: import("./codevalancheSteerClientOutboxContract.ts").SteerClientJson
    "live.stream": import("./codevalancheAgentRunningWork.ts").CodevalancheRunningWorkObservationFrame
    "runs.list": import("./codevalancheAgentProtocolClient.ts").CodevalancheAgentRunHistoryResponse
    "runs.events.detail": import("./codevalancheAgentRunEventsPage.ts").CodevalancheAgentRunEventDetailResponse
    "runs.observe": import("./codevalancheAgentProtocolStreamClient.ts").CodevalancheAgentRunObservationOutcome
    "runs.steps": import("./codevalancheAgentRunStepsClient.ts").CodevalancheAgentRunStepsFetchResult
    "runs.execute.stream": import("./codevalancheAgentApiResponse.ts").CodevalancheAgentApiResponse
  }
}
