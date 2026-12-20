import { createCodevalancheDesktopUpdateInstallCoordinator, type CodevalancheDesktopUpdateInstallAction } from "./codevalancheDesktopUpdateInstallCoordinator.ts"
import type { CodevalancheDesktopUpdateRestartBridgeResult } from "../codevalancheDesktopStagedInstallClient.ts"

type CoordinatorInput = Parameters<typeof createCodevalancheDesktopUpdateInstallCoordinator>[0]
export type CodevalancheDesktopUpdateInstallOwnerInput = Pick<CoordinatorInput, "now" | "schedule" | "cancelTimer"> & {
  publishActivity: () => Promise<unknown>
  observeRestart: (version: string) => Promise<CodevalancheDesktopUpdateRestartBridgeResult>
  launchInstall: (version: string) => Promise<{ ok: boolean; error?: string }>
  launchOpen: (version: string) => Promise<{ ok: boolean; error?: string }>
  deferredVersion?: string
}

export function createCodevalancheDesktopUpdateInstallOwner(input: CodevalancheDesktopUpdateInstallOwnerInput) {
  const coordinator = createCodevalancheDesktopUpdateInstallCoordinator({
    now: input.now, schedule: input.schedule, cancelTimer: input.cancelTimer,
    readReadiness: async (version) => {
      if (await input.publishActivity() !== true) return { free: false, error: "update_activity_unavailable" }
      const answer = await input.observeRestart(version)
      const observation = answer.observation
      const free = answer.ok === true && observation?.activeTaskCount === 0 && observation.version === version && observation.rollback === false
      return { free, error: free ? undefined : answer.error || "update_activity_running" }
    },
  })
  let surfaces = 0
  let hasRetainedSurface = false
  return {
    ...coordinator,
    retainSurface() {
      hasRetainedSurface = true
      surfaces++
      let retained = true
      return () => {
        if (!retained) return
        retained = false
        if (--surfaces === 0) coordinator.cancel()
      }
    },
    request(version: string, action: CodevalancheDesktopUpdateInstallAction = "install", automatic = false) {
      if (hasRetainedSurface && surfaces === 0) return Promise.resolve({ outcome: "cancelled" as const })
      return coordinator.request({ version, action, automatic, launch: () => action === "open-installer" ? input.launchOpen(version) : input.launchInstall(version) })
    },
  }
}

export type CodevalancheDesktopUpdateInstallOwner = ReturnType<typeof createCodevalancheDesktopUpdateInstallOwner>
let sharedOwner: CodevalancheDesktopUpdateInstallOwner | null = null
export function getCodevalancheDesktopUpdateInstallOwner(input: CodevalancheDesktopUpdateInstallOwnerInput): CodevalancheDesktopUpdateInstallOwner
export function getCodevalancheDesktopUpdateInstallOwner(): CodevalancheDesktopUpdateInstallOwner | null
export function getCodevalancheDesktopUpdateInstallOwner(input?: CodevalancheDesktopUpdateInstallOwnerInput) {
  if (!sharedOwner && input) sharedOwner = createCodevalancheDesktopUpdateInstallOwner(input)
  if (sharedOwner && input?.deferredVersion && sharedOwner.snapshot().phase === "idle") sharedOwner.defer(input.deferredVersion)
  return sharedOwner
}
