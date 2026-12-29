import { readAcpMutation } from "../../../../lib/generated/contracts/acp-mutation-replies.ts"
import { CodevalancheConnectionInstanceIdSchema } from "../../../../lib/ai/codevalancheConnectionsContracts.ts"
import type { CodevalancheSettingsTranslationKey } from "../../../../lib/localization/codevalancheSettingsLocaleKeys.ts"
import { createCodevalancheSettingsMessage as message } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import type { AiConnectionsOwnedCompletion } from "./aiConnectionsOperationOwner.ts"
import { isCodevalancheStudioError } from "../../_components/codevalancheStudioErrors.ts"
import { CODEVALANCHE_ROUTE_NO_LIMIT, type CodevalancheRouteRequestInit } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import type { CodevalancheAcpSetupRequest } from "../../../../lib/desktop/codevalancheDesktopAcpSetup.ts"

const ERROR_MESSAGES: Readonly<Record<string, CodevalancheSettingsTranslationKey>> = {
  acp_authentication_required: "settings.aiConnections.acpAuthenticationRequired",
  // A setup that ended before the agent answered, or without a folder of its own: nothing more is known.
  acp_initialize_failed: "settings.aiConnections.operationFailed",
  acp_managed_profile_required: "settings.aiConnections.operationFailed",
  acp_integrity_mismatch: "settings.aiConnections.acpIntegrityMismatch",
  acp_package_manager_missing: "settings.aiConnections.acpPackageManagerMissing",
  acp_publisher_checksum_required: "settings.aiConnections.acpPublisherChecksumRequired",
}
const BUSY_ATTEMPTS = 3
type AcpReply = ReturnType<typeof readAcpMutation>

const isBusy = (error: unknown) => isCodevalancheStudioError(error, "desktop_provider_settings_busy")

/** The request of a setup. A dedicated agent is a large download first: the engine ends one that stopped moving. */
export function aiConnectionsAcpSetupInit(request: CodevalancheAcpSetupRequest): CodevalancheRouteRequestInit {
  return { ...(request.kind === "dedicated" ? CODEVALANCHE_ROUTE_NO_LIMIT : {}),
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) }
}

/**
 * One ACP / OpenCode / Pi setup, ending in a result the operation owner can settle (review A1-02).
 *
 * Nothing here throws: a thrown controller becomes an owner "pending" with no way out, and the
 * offer stayed stuck until the app restarted. A lost or unreadable answer is "failed" (the setup
 * request carries its requestId, so trying again reuses it). After the server created the
 * connection, the provider route still has to be switched on; a settings save already in progress
 * ("busy") is waited out a few times, then left pending with a reconcile that tries only that step
 * again, never the setup itself.
 */
export async function completeAiConnectionsAcpSetup(input: {
  post: () => Promise<Response>
  enableRoute: () => Promise<void>
  refresh: () => Promise<unknown>
  wait?: (ms: number) => Promise<void>
}): Promise<AiConnectionsOwnedCompletion> {
  const wait = input.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const refresh = () => input.refresh().catch(() => undefined)
  const failed = (connectionId: AiConnectionsOwnedCompletion["connectionId"], key: CodevalancheSettingsTranslationKey = "settings.aiConnections.operationFailed"): AiConnectionsOwnedCompletion =>
    ({ state: "failed", connectionId, message: message(key) })
  let response: Response, result: AcpReply
  try {
    response = await input.post()
    result = readAcpMutation(await response.json())
  } catch {
    await refresh()
    return failed(null)
  }
  const id = CodevalancheConnectionInstanceIdSchema.safeParse(result?.ok ? result.connectionId : undefined)
  if (!response.ok || !id.success) {
    await refresh()
    return failed(id.success ? id.data : null, result?.ok === false ? ERROR_MESSAGES[result.error] : undefined)
  }
  const connectionId = id.data
  const finish = async (): Promise<AiConnectionsOwnedCompletion> => {
    for (let attempt = 1; ; attempt++) {
      try {
        await input.enableRoute()
        break
      } catch (error) {
        if (isBusy(error) && attempt < BUSY_ATTEMPTS) { await wait(400 * attempt); continue }
        await refresh()
        return isBusy(error) ? { state: "pending", connectionId, reconcile: finish } : failed(connectionId)
      }
    }
    await refresh()
    return { state: "completed", connectionId }
  }
  return finish()
}

/** A management request (PATCH) that cannot leave the owner stuck: a lost answer is a failure to try again. */
export async function completeAiConnectionsAcpManagement(input: {
  connectionId: NonNullable<AiConnectionsOwnedCompletion["connectionId"]>
  detach: boolean
  patch: () => Promise<Response>
  refresh: () => Promise<unknown>
}): Promise<AiConnectionsOwnedCompletion> {
  let response: Response | null = null, result: AcpReply
  try {
    response = await input.patch()
    result = readAcpMutation(await response.json())
  } catch {
    // Reported below as a failure; the inventory read shows what happened.
    result = null
  }
  await input.refresh().catch(() => undefined)
  return response?.ok && result?.ok && result.connectionId === input.connectionId
    ? { state: "completed", connectionId: input.connectionId, ...(input.detach ? { connectionEffect: "retire_managed" as const } : {}) }
    : { state: "failed", connectionId: input.connectionId, message: message("settings.aiConnections.operationFailed") }
}
