import { SUPABASE_TOOLS, readCodevalancheSupabaseToolRunner } from "./supabase/codevalancheSupabaseToolCatalog.ts"
import { supabaseToolsAvailable } from "./supabase/codevalancheSupabaseService.ts"
/**
 * The dynamic tools Codevalanche itself offers a Codex thread, in one place.
 *
 * Codex sees our own tools (computer use, the browser, peers, the preview, the
 * agent's wake-ups) as `dynamicTools` on `thread/start`. Which of them are
 * offered depends only on what the run resolved: the computer-use offer and the
 * hosts that answered. With the `progressiveSkills` kill switch on (W6 item 7)
 * each of ours is reduced to one line plus `read_tool_guide`; off, the exact
 * list goes out unchanged. The provider keeps the resolution of the hosts; this
 * module only turns that outcome into the list.
 */
import { listCodevalancheBrowserDynamicTools } from "./codevalancheDesktopBrowserTools.ts"
import { listCodevalancheComputerUseDynamicTools } from "./codevalancheDesktopComputerUseTools.ts"
import { listCodevalanchePeerDynamicTools, type CodevalancheDesktopPeerHost } from "./codevalancheDesktopPeerTools.ts"
import { listCodevalanchePreviewDynamicTools } from "./codevalancheDesktopPreviewTools.ts"
import { discloseCodevalancheDynamicToolsProgressively, isCodevalancheProgressiveToolDisclosureEnabled } from "./codevalancheDesktopProgressiveToolDisclosure.ts"
import { listCodevalancheWakeDynamicTools } from "./codevalancheDesktopWakeTools.ts"

export type CodexCliDynamicToolOfferInput = Readonly<{
  computerUse: boolean
  browserHost?: Readonly<{ screenshotSupported?: boolean }> | null
  peerHost?: Pick<CodevalancheDesktopPeerHost, "legacyEnabled" | "projects"> | null
  previewHost?: Readonly<{ androidOffered?: boolean; vercel?: boolean }> | null
  wakeHost?: Readonly<{ monitorsOffered: boolean }> | null
}>

export function listCodexCliOfferedDynamicTools(input: CodexCliDynamicToolOfferInput, env: NodeJS.ProcessEnv = process.env) {
  return discloseCodevalancheDynamicToolsProgressively([
    ...(supabaseToolsAvailable(env) && readCodevalancheSupabaseToolRunner() ? SUPABASE_TOOLS.map(tool => ({type: "function" as const, ...tool, deferLoading: false})) : []),
    ...(input.computerUse ? listCodevalancheComputerUseDynamicTools() : []),
    ...(input.browserHost ? listCodevalancheBrowserDynamicTools(input.browserHost.screenshotSupported) : []),
    ...(input.peerHost ? listCodevalanchePeerDynamicTools(input.peerHost) : []),
    ...(input.previewHost ? listCodevalanchePreviewDynamicTools(input.previewHost.androidOffered === true, input.previewHost.vercel === true) : []),
    ...(input.wakeHost ? listCodevalancheWakeDynamicTools(input.wakeHost.monitorsOffered) : []), // W6 items 16-17
  ], isCodevalancheProgressiveToolDisclosureEnabled(env))
}
