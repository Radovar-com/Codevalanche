import type { ReactNode } from 'react'
import { preload } from 'react-dom'
import { codevalancheShellNotifications } from '@/lib/codevalanche/shellNotifications'
import { CODEVALANCHE_STUDIO_BOOT_GATE_MARK_URL } from '@/app/studio/_components/boot/codevalancheStudioBootGateModel'
import { AppToaster } from '@/app/_components/AppToaster'
import { CodevalancheStudioUiStatePicker } from '@/app/studio/_components/CodevalancheStudioUiStatePicker'
import { CodevalancheStudioStaticNavigationProvider } from '@/app/studio/_components/boot/CodevalancheStudioStaticNavigationProvider'
import { StaticStudioLayoutChrome } from '../../components/StaticStudioLayoutChrome'
import { CodevalancheOnboardingGate } from '@/app/studio/_components/onboarding/CodevalancheOnboardingGate'
import { CodevalancheStudioQuitGate } from '@/app/studio/_components/CodevalancheStudioQuitGate'
import { CodevalancheStudioPanelBoundary } from '@/app/studio/_components/CodevalancheStudioPanelBoundary'
// 11 Nov 2026: the desktop app renders THIS layout, not app/studio/layout.tsx;
// the heartbeat mounted only there never ran in 1.1.55 (no "voice read" in main.log).
import { CodevalancheStudioPageHeartbeat } from '@/app/studio/_components/CodevalancheStudioPageHeartbeat'
// 11 Nov 2026: added to the web layout on 8 Nov, never mounted here, so the desktop
// app had no low-disk warning and no opt-in error reports. Both answer natively
// (native_route_storage.rs, native_route_error_reports.rs).
import { CodevalancheStorageHost } from '@/app/studio/_components/storage/CodevalancheStorageDialog'
import { CodevalancheDurableRendererPreferencesMirror } from '@/app/studio/_components/CodevalancheDurableRendererPreferencesMirror'
import { CodevalancheErrorReportsBoot } from '@/app/studio/_components/CodevalancheErrorReportsBoot'

export default function StaticStudioLayout({ children }: { children: ReactNode }) {
  preload(CODEVALANCHE_STUDIO_BOOT_GATE_MARK_URL, { as: 'image', crossOrigin: 'anonymous', fetchPriority: 'high' })
  return (
    <CodevalancheStudioStaticNavigationProvider refreshScope>
    {/* Outside the chrome, so they also run on the settings page. The first keeps on
        disk what the second changes, so it has to listen before it. */}
    <CodevalancheStudioPanelBoundary name="preferences-mirror"><CodevalancheDurableRendererPreferencesMirror /></CodevalancheStudioPanelBoundary>
    <CodevalancheStudioPanelBoundary name="error-reports"><CodevalancheErrorReportsBoot /></CodevalancheStudioPanelBoundary>
    <StaticStudioLayoutChrome notifications={codevalancheShellNotifications} shellOverlays={<>
      <CodevalancheStudioPanelBoundary name="onboarding"><CodevalancheOnboardingGate /></CodevalancheStudioPanelBoundary>
      <CodevalancheStudioPanelBoundary name="quit"><CodevalancheStudioQuitGate /></CodevalancheStudioPanelBoundary>
      <CodevalancheStudioPanelBoundary name="page-heartbeat"><CodevalancheStudioPageHeartbeat /></CodevalancheStudioPanelBoundary>
      <CodevalancheStudioPanelBoundary name="toasts"><AppToaster /></CodevalancheStudioPanelBoundary>
      <CodevalancheStudioPanelBoundary name="storage"><CodevalancheStorageHost /></CodevalancheStudioPanelBoundary>
      <CodevalancheStudioPanelBoundary name="ui-state-picker"><CodevalancheStudioUiStatePicker /></CodevalancheStudioPanelBoundary>
    </>}>
      {children}
    </StaticStudioLayoutChrome>
    </CodevalancheStudioStaticNavigationProvider>
  )
}
