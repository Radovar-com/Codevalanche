import { headers } from "next/headers"

import { readCodevalancheCspNonce } from "@/lib/security/codevalancheCspNonce.ts"

import { buildStudioDurableRendererPreferencesSeedScript } from "@/lib/codevalanche/studio/studioDurableRendererPreferencesSeed.ts"
import { readStudioAppUiState } from "@/lib/codevalanche/studio/studioUiStateStore.ts"
import { resolveCodevalancheWorkspaceTenantContext } from "@/lib/codevalanche/workspace/workspaceTenantContext.ts"

import type { ReactNode } from "react"
import { preload } from "react-dom"
import { codevalancheShellNotifications } from "@/lib/codevalanche/shellNotifications"
import { CODEVALANCHE_STUDIO_BOOT_GATE_MARK_URL } from "./_components/boot/codevalancheStudioBootGateModel"
import { AppToaster } from "@/app/_components/AppToaster"
import { CodevalancheStorageHost } from "@/app/studio/_components/storage/CodevalancheStorageDialog"
import { CodevalancheStudioUiStatePicker } from "./_components/CodevalancheStudioUiStatePicker"
import { StudioLayoutChrome } from "./_components/StudioLayoutChrome"
// P17: each window-level overlay fails by itself; a broken gate never takes the window with it.
import { CodevalancheStudioPanelBoundary } from "./_components/CodevalancheStudioPanelBoundary"
import { CodevalancheOnboardingGate } from "./_components/onboarding/CodevalancheOnboardingGate"
// Lot E — E5 (Q87): the question a close asks while tasks are running.
import { CodevalancheStudioQuitGate } from "./_components/CodevalancheStudioQuitGate"
// 10 Nov 2026: a frozen page is named in main.log (window::page_watchdog).
import { CodevalancheStudioPageHeartbeat } from "./_components/CodevalancheStudioPageHeartbeat"
import { CodevalancheWebRemoteApprovals } from "./_components/CodevalancheWebRemoteApprovals"
// Audit UI-04: preferences kept across restarts, back before the page reads them.
import { CodevalancheDurableRendererPreferencesSeed } from "./_components/CodevalancheDurableRendererPreferencesSeed"
import { CodevalancheDurableRendererPreferencesMirror } from "./_components/CodevalancheDurableRendererPreferencesMirror"
// Opt-in error reports (8 Nov 2026): after the mirror, before the page.
import { CodevalancheErrorReportsBoot } from "./_components/CodevalancheErrorReportsBoot"

// The active identity is resolved from the REAL session everywhere it is
// rendered: the chrome gate reads useCodevalancheSession()
// (StudioLayoutChrome.tsx) and the account menu builds its display from the
// same /api/codevalanche/auth/session claims (CodevalancheStudioSidebarAccountMenu).
// The seeded shell-user mock that used to be threaded through here fed a prop
// GlobalSidebar never rendered; it is gone so no mock identity flows into the
// Studio chrome at all.
export default function StudioLayout({ children }: { children: ReactNode }) {
  // #12: the boot cover's mark, asked for with the document head so its first
  // frame carries the mark the shell skeleton was showing (see the constant).
  preload(CODEVALANCHE_STUDIO_BOOT_GATE_MARK_URL, { as: "image", crossOrigin: "anonymous", fetchPriority: "high" })
  return (
    <>
      {/* The chrome withholds its children while the session loads. Keep this
          script outside it so the initial HTML restores the theme before boot. */}
      <StudioPreferencesSeed />
      {/* S4: the overlays travel as their own prop so the chrome can leave them
          out of a bare window (the Computer Use mini-window), where the
          onboarding gate, the quit gate and toasts have no business. */}
      <StudioLayoutChrome notifications={codevalancheShellNotifications} shellOverlays={<>
        {/* The guided setup mounts here rather than inside the Studio shell.

            Two reasons, and the second is the operational one. It needs to cover
            every Studio route, including the standalone settings page a first run
            can land on before any workspace exists - the shell does not render
            there. And it takes no props: everything it needs it reads from the
            canonical endpoints itself, so mounting it costs one line and couples
            it to nothing that is being rewritten elsewhere.

            It renders NOTHING unless resolveCodevalancheOnboardingLaunch says so, so
            the cost to every existing user is one settings read. */}
        <CodevalancheStudioPanelBoundary name="onboarding"><CodevalancheOnboardingGate /></CodevalancheStudioPanelBoundary>
        <CodevalancheStudioPanelBoundary name="web-remote-approvals"><CodevalancheWebRemoteApprovals /></CodevalancheStudioPanelBoundary>
        {/* Lot E — E5 (Q87): holds nothing in a browser tab; see the component. */}
        <CodevalancheStudioPanelBoundary name="quit"><CodevalancheStudioQuitGate /></CodevalancheStudioPanelBoundary>
        <CodevalancheStudioPanelBoundary name="page-heartbeat"><CodevalancheStudioPageHeartbeat /></CodevalancheStudioPanelBoundary>
        <CodevalancheStudioPanelBoundary name="toasts"><AppToaster /></CodevalancheStudioPanelBoundary>
        {/* Settings > Storage and the "Low disk space" warning (8 Nov 2026). */}
        <CodevalancheStudioPanelBoundary name="storage"><CodevalancheStorageHost /></CodevalancheStudioPanelBoundary>
        {/* Dev-only. Renders null in any non-development build. */}
        <CodevalancheStudioPanelBoundary name="ui-state-picker"><CodevalancheStudioUiStatePicker /></CodevalancheStudioPanelBoundary>
      </>}>
        <CodevalancheStudioPanelBoundary name="preferences-mirror"><CodevalancheDurableRendererPreferencesMirror /></CodevalancheStudioPanelBoundary>
        <CodevalancheStudioPanelBoundary name="error-reports"><CodevalancheErrorReportsBoot /></CodevalancheStudioPanelBoundary>
        {children}
      </StudioLayoutChrome>
    </>
  )
}

// Remain an async child so preloading and the other layout children can start
// before the store responds. A missing document must not trigger a nonce read.
async function StudioPreferencesSeed() {
  const script = await readSeedScript()
  if (!script) return null
  const nonce = await readCodevalancheCspNonce()
  return <CodevalancheDurableRendererPreferencesSeed script={script} nonce={nonce} />
}

async function readSeedScript(): Promise<string | null> {
  try {
    const tenantContext = resolveCodevalancheWorkspaceTenantContext(
      new Request("http://codevalanche.local/studio", { headers: new Headers(await headers()) }),
    )
    const document = await readStudioAppUiState({ tenantId: tenantContext.tenantId, userId: tenantContext.userId })
    return document ? buildStudioDurableRendererPreferencesSeedScript(document.rendererPreferences) : null
  } catch {
    return null
  }
}
