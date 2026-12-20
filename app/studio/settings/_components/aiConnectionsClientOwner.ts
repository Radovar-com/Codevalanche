import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { AiConnectionsOperationOwner } from "./aiConnectionsOperationOwner.ts"
import { refreshAiConnectionsInventory, createAiConnectionsModelRefreshScheduler } from "./aiConnectionsRefresh.ts"
import { isCodevalancheDesktopConnectionsAvailableFromGlobal, listCodevalancheDesktopConnectionsFromGlobal } from "../../../../lib/desktop/codevalancheDesktopSecretsClient.ts"
import { fetchCodevalancheDesktopModels, completeCodevalancheDesktopModelsColdRead } from "../../../../lib/desktop/codevalancheDesktopModelPickerClient.ts"
import { bindCodevalancheDesktopModelsAuthorityProfileScope, readCodevalancheDesktopModelsAuthorityProfileScope } from "../../../../lib/desktop/codevalancheDesktopModelsAuthoritySnapshot.ts"
import { observeAiConnectionsProfile } from "./aiConnectionsProfileObservation.ts"

/** Browser app lifetime only; retained operations contain safe IDs, never key input. */
export async function refreshAiConnectionsClientInventory(scope?: string | null): Promise<boolean> {
  if (scope !== undefined && (!scope || readCodevalancheDesktopModelsAuthorityProfileScope() !== scope)) return false
  return refreshAiConnectionsInventory({ nativeAvailable: isCodevalancheDesktopConnectionsAvailableFromGlobal(),
    readNative: () => listCodevalancheDesktopConnectionsFromGlobal(), readModels: options => fetchCodevalancheDesktopModels(codevalancheRouteFetch, { ...options,
      isCancelled: () => scope !== undefined && readCodevalancheDesktopModelsAuthorityProfileScope() !== scope }) })
}
const owners = new Map<string | null, AiConnectionsOperationOwner>()
export function activateAiConnectionsClientProfile(scope: string | null): void {
  const changed = (current: string | null) => {
    bindCodevalancheDesktopModelsAuthorityProfileScope(current)
    for (const owner of owners.values()) owner.refreshAvailability()
  }
  if (!observeAiConnectionsProfile(scope, changed)) return
  changed(scope)
}
export function getAiConnectionsClientOwner(scope: string | null = null): AiConnectionsOperationOwner {
  let owner = owners.get(scope)
  if (!owner) {
    owner = new AiConnectionsOperationOwner(() => refreshAiConnectionsClientInventory(scope), () => !!scope && readCodevalancheDesktopModelsAuthorityProfileScope() === scope,
      () => refreshAiConnectionsClientModels(scope))
    owners.set(scope, owner)
  }
  return owner
}
const schedulers = new Map<string | undefined, ReturnType<typeof createAiConnectionsModelRefreshScheduler>>()
/** An actual authentication transition invalidates old account discovery in the same feed. */
export function refreshAiConnectionsClientModels(scope?: string | null): void {
  if (scope !== undefined && (!scope || readCodevalancheDesktopModelsAuthorityProfileScope() !== scope)) return
  const cancelled = () => scope !== undefined && readCodevalancheDesktopModelsAuthorityProfileScope() !== scope
  const fetchScoped: typeof fetch = (input, init) => {
    if (cancelled()) return Promise.reject(new Error("connection_profile_changed"))
    return codevalancheRouteFetch(input, init)
  }
  let rediscover = schedulers.get(scope ?? undefined)
  if (!rediscover) {
    rediscover = createAiConnectionsModelRefreshScheduler({
      readFresh: () => fetchCodevalancheDesktopModels(fetchScoped, { fresh: true, isCancelled: cancelled }),
      publishCurrent: () => fetchCodevalancheDesktopModels(fetchScoped, { connectionsOnly: true, isCancelled: cancelled }),
      // A cold read attaches to the profile active when it starts.
      finishCold: async () => {
        if (!cancelled()) await completeCodevalancheDesktopModelsColdRead(fetchScoped)
      },
    })
    schedulers.set(scope ?? undefined, rediscover)
  }
  void rediscover().catch(() => undefined)
}
