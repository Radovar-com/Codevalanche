/**
 * The context window the Claude Code live meter shows before this run's own
 * `result` names one.
 *
 * W3-F4/F5: on a local engine none of this applies (the engine's own window
 * wins), so both routes below are false there.
 * #52: on a native cloud credential route, the window learned for this model.
 * On a vendor gateway (integrator, 11 Oct, option D) the window is Claude
 * Code's own default, the one it compacts against there, labelled as such.
 * W6 item 11: the same resolver every other surface asks (handoff, picker). The
 * hand-written catalog is left out on purpose: on these two routes the number
 * is what Claude Code itself runs the model at. A native route with nothing
 * learned or named stays unknown until the CLI reports (never the default).
 */
import { resolveCodevalancheModelWindow } from "../../../../../lib/agent/codevalancheModelWindowResolver.ts"
import { isCodevalancheNativeCloudCredentialRoute, readCodevalancheLearnedModelWindow } from "../../../../../lib/desktop/codevalancheDesktopLearnedModelWindowStore.ts"

export type ClaudeCliModelWindowRoute = { readonly credentialRoute: string; readonly selectedModelId: string }

export type ClaudeCliPreReportModelWindow = Readonly<{
  nativeWindowRoute: boolean
  gatewayWindowRoute: boolean
  /** The window shown until the CLI reports one, or null when it is unknown. */
  learnedWindowTokens: number | null
  /** True only when that number was learned from an earlier report (labelled `learned`). */
  learnedWindowIsLearned: boolean
}>

export function resolveClaudeCliPreReportModelWindow(
  windowRoute: ClaudeCliModelWindowRoute | null,
  onLocalEngine: boolean,
  usageEnv?: Record<string, string | undefined>,
): ClaudeCliPreReportModelWindow {
  const nativeWindowRoute = Boolean(windowRoute && !onLocalEngine && isCodevalancheNativeCloudCredentialRoute("claude-code", windowRoute.credentialRoute))
  const gatewayWindowRoute = Boolean(windowRoute && !onLocalEngine && windowRoute.credentialRoute === "vendor_api_gateway")
  const preReportWindow = windowRoute && (nativeWindowRoute || gatewayWindowRoute)
    ? resolveCodevalancheModelWindow({ selectedModelId: windowRoute.selectedModelId, harnessId: "claude-code", catalog: [],
      learned: nativeWindowRoute ? readCodevalancheLearnedModelWindow({ harnessId: "claude-code", selectedModelId: windowRoute.selectedModelId }, usageEnv) : null })
    : null
  const learnedWindowTokens = preReportWindow && (gatewayWindowRoute || preReportWindow.source === "learned" || preReportWindow.source === "native") ? preReportWindow.windowTokens : null
  return { nativeWindowRoute, gatewayWindowRoute, learnedWindowTokens, learnedWindowIsLearned: preReportWindow?.source === "learned" }
}
