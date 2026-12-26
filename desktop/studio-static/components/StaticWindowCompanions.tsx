'use client'

import { CodevalancheDurableRendererPreferencesMirror } from '@/app/studio/_components/CodevalancheDurableRendererPreferencesMirror'
import { CodevalancheErrorReportsBoot } from '@/app/studio/_components/CodevalancheErrorReportsBoot'
import { CodevalancheStudioPanelBoundary } from '@/app/studio/_components/CodevalancheStudioPanelBoundary'

/** What runs beside the page in a small window, as it does in the Studio. */
export function StaticWindowCompanions() {
  return <>
    {/* First: it keeps on disk what the next one changes. */}
    <CodevalancheStudioPanelBoundary name="preferences-mirror"><CodevalancheDurableRendererPreferencesMirror /></CodevalancheStudioPanelBoundary>
    <CodevalancheStudioPanelBoundary name="error-reports"><CodevalancheErrorReportsBoot /></CodevalancheStudioPanelBoundary>
  </>
}
