import { createCodevalancheDesktopCliAutoUpdateLifecycle, readCodevalancheDesktopCliAutoUpdateApplyResult } from "@/lib/desktop/codevalancheDesktopCliAutoUpdateLifecycle"
import { fetchCodevalancheDesktopRuntimeInventory } from "@/lib/desktop/codevalancheDesktopRuntimeInventoryClient"
import { fetchCodevalancheDesktopSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import { readNotificationSettings } from "@/lib/desktop/notifications/notificationStateRead"
import { isCodevalancheDesktopAutomaticCliUpdateEnabled } from "@/lib/desktop/updates/codevalancheDesktopUpdateAutoDownload"
import {
  readCodevalancheDesktopCliUpdateInUse,
  runCodevalancheDesktopCliUpdate,
  reportCodevalancheDesktopCliAutoUpdateRun,
  runCodevalancheDesktopCodexRuntimePackInstall,
} from "@/app/studio/settings/_components/codevalancheDesktopCliMaintenanceActions"
import { publishCodevalancheDesktopCliAutoUpdated, publishCodevalancheDesktopCliAutoUpdateFailed } from "@/app/studio/settings/_components/codevalancheDesktopProviderRuntimeEvents"

type CodevalancheStudioCliAutoUpdateLifecycle = ReturnType<typeof createCodevalancheDesktopCliAutoUpdateLifecycle>
const lifecycleKey = Symbol.for("codevalanche.studio.cli-auto-update-lifecycle.v1")

/**
 * The one automatic CLI update lifecycle of this renderer, wired to the doors a
 * Settings click uses: the runtime-pack route (manifest target) for Codex, the
 * host's native update for Claude Code, and the provider-runtime
 * publish afterwards. Its decisions go to sidecar.log, and a failure also to
 * the CLI's Settings row (#151). One per page, so a
 * remounted sidebar never starts a second schedule or forgets a backoff.
 */
export function getCodevalancheStudioCliAutoUpdateLifecycle(): CodevalancheStudioCliAutoUpdateLifecycle {
  const holder = globalThis as typeof globalThis & { [lifecycleKey]?: CodevalancheStudioCliAutoUpdateLifecycle }
  return holder[lifecycleKey] ??= createCodevalancheDesktopCliAutoUpdateLifecycle({
    readEnabled: async () => {
      const result = await readNotificationSettings(() => fetchCodevalancheDesktopSettings())
      return { ok: result.ok, enabled: isCodevalancheDesktopAutomaticCliUpdateEnabled(result.settings.updates) }
    },
    readInventory: async () => (await fetchCodevalancheDesktopRuntimeInventory({ refresh: false })).inventory,
    readInUse: (cliId) => readCodevalancheDesktopCliUpdateInUse(cliId),
    apply: async (candidate) => readCodevalancheDesktopCliAutoUpdateApplyResult(candidate,
      candidate.cliId === "claude"
        ? await runCodevalancheDesktopCliUpdate("claude")
        : await runCodevalancheDesktopCodexRuntimePackInstall(undefined, "manifest")),
    onUpdated: (update) => publishCodevalancheDesktopCliAutoUpdated(update),
    // #151: the CLI's Settings row says when automatic updates keep failing.
    onFailed: (failure) => publishCodevalancheDesktopCliAutoUpdateFailed(failure),
    report: (report) => { void reportCodevalancheDesktopCliAutoUpdateRun(report) },
  })
}
