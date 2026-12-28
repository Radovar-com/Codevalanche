import type { ArcadeAdmission, ArcadeNativeGameRequest } from "@/lib/contracts/arcade/hostContract.ts"
import type { CodevalancheComposerFastModeSubmission } from "./codevalancheComposerFastModeBinding.ts"
import type { StudioChatSubmissionContext } from "./codevalancheStudioChatPanelProps"

type SenderPorts = Parameters<typeof import("./CodevalancheArcadeSubmit").submitArcadeGame>[0]

/** The chat's door for a game request. Its code loads only when somebody asks for a game. */
export function arcadeGameSender(ports: SenderPorts) {
  return async function generateGame(request: ArcadeNativeGameRequest, fastMode: CodevalancheComposerFastModeSubmission | null,
    executionContext: StudioChatSubmissionContext["executionContext"]): Promise<ArcadeAdmission> {
    const { submitArcadeGame } = await import("./CodevalancheArcadeSubmit")
    return submitArcadeGame(ports, request, fastMode, executionContext)
  }
}
