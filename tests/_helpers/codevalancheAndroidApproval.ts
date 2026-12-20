import { randomUUID } from "node:crypto"
import type { CodevalancheAgentRunOwnerStreamEmitter } from "../../lib/agent/codevalancheAgentRunOwner.ts"
import { waitForCodevalancheDesktopNativeApproval } from "../../lib/desktop/codevalancheDesktopNativeApprovalBridge.ts"
import { traceCodevalancheRun } from "../../lib/desktop/codevalancheDesktopRunTrace.ts"
import type { CodevalancheDesktopPreviewHostResolver } from "../../lib/desktop/codevalancheDesktopPreviewTools.ts"
import {
  AndroidDeviceError,
  validateAndroidAction,
  type AndroidAction,
  type AndroidActionApprover,
} from "../../lib/android/codevalancheAndroidContracts.ts"

type PreviewBinding = { runId: string | undefined; workspaceId: string; workspaceRoot: string }
type PreviewApprovalOptions = {
  harnessId: "claude-code" | "codex"
  emit: Pick<CodevalancheAgentRunOwnerStreamEmitter, "approvalRequested">
  signal: AbortSignal
  enabled?: boolean
  preparation?: {
    measure<T>(step: "preview_resolution", work: () => Promise<T>): Promise<T>
  } | null
}

/** Keep provider wiring readable without changing native approval or preparation ownership. */
export async function resolveAndroidPreviewHost(
  resolver: CodevalancheDesktopPreviewHostResolver | undefined,
  binding: PreviewBinding,
  options: PreviewApprovalOptions,
) {
  const resolve = async () => {
    const { runId } = binding
    if (!runId || options.enabled === false) return undefined
    return resolver?.({
      runId,
      workspaceId: binding.workspaceId,
      workspaceRoot: binding.workspaceRoot,
      approveAndroid: createAndroidConversationApprover({
        runId,
        harnessId: options.harnessId,
        emit: options.emit,
        signal: options.signal,
      }),
    }).catch(() => undefined)
  }
  const host = options.preparation
    ? await options.preparation.measure("preview_resolution", resolve).catch(() => undefined)
    : await resolve()
  // W2-A04: retain Claude's existing preview offer trace before a harness starts a server by hand.
  if (options.harnessId === "claude-code" && binding.runId) {
    traceCodevalancheRun(binding.runId, host ? "preview_tools.offered" : "preview_tools.absent", {
      resolverPresent: Boolean(resolver),
    })
  }
  return host
}

async function actionTitle(action: AndroidAction): Promise<string> {
  const [
    { loadCodevalancheDesktopSettings },
    fs,
    { resolveCodevalancheUiLocale },
    { loadCodevalancheLocaleBundle },
    { createCodevalancheTranslator },
  ] = await Promise.all([
    import("../../lib/desktop/codevalancheDesktopSettingsLoader.ts"),
    import("node:fs/promises"),
    import("../../lib/localization/codevalancheLocaleResolution.ts"),
    import("../../lib/localization/codevalancheLocaleBundleRegistry.ts"),
    import("../../lib/localization/codevalancheLocaleMessages.ts"),
  ])
  const settings = await loadCodevalancheDesktopSettings({ readText: (file) => fs.readFile(file, "utf8") })
  const locale = resolveCodevalancheUiLocale({
    selection: settings.settings.localization?.uiLocale,
    systemLocales: [Intl.DateTimeFormat().resolvedOptions().locale],
  }).resolvedLocale
  await loadCodevalancheLocaleBundle(locale)
  const keys = {
    screenshot: "capture",
    tap: "tap",
    swipe: "swipe",
    type: "send",
    key: "key",
    rotate: "rotate",
    install: "installApk",
    launch: "launch",
    logs: "logs",
  } as const
  return `Android · ${createCodevalancheTranslator(locale).t(`studio.android.${keys[action.action]}`)}`
}
export function createAndroidConversationApprover(input: {
  runId: string
  harnessId: "claude-code" | "codex"
  emit: Pick<CodevalancheAgentRunOwnerStreamEmitter, "approvalRequested">
  signal: AbortSignal
  title?: typeof actionTitle
}): AndroidActionApprover {
  return async (raw, signal) => {
    const action = validateAndroidAction(raw),
      combined = signal ? AbortSignal.any([signal, input.signal]) : input.signal
    combined.throwIfAborted()
    const title = await (input.title ?? actionTitle)(action)
    combined.throwIfAborted()
    const approvalId = `native_android_${randomUUID()}`,
      scope = action.action === "install" || action.action === "launch" ? "terminal.exec" : "remote.execute",
      method = `android_device.${action.action}`
    input.emit.approvalRequested({
      approvalId,
      scope,
      boundary: "run",
      nativeRequest: {
        harnessId: input.harnessId,
        method,
        title,
        ...(action.apk || action.component || action.url
          ? { commandPreview: action.apk ?? action.component ?? action.url }
          : {}),
      },
    })
    const decision = await waitForCodevalancheDesktopNativeApproval({
      runId: input.runId,
      approvalId,
      harnessId: input.harnessId,
      method,
      scope,
      signal: combined,
    })
    if (decision === "deny") throw new AndroidDeviceError("permission")
    return { approvalId }
  }
}
