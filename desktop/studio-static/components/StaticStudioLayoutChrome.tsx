'use client'

import type { ComponentProps } from 'react'
import { usePathname } from 'next/navigation'
import { CodevalancheStudioPanelBoundary } from '@/app/studio/_components/CodevalancheStudioPanelBoundary'
import { StudioLayoutChrome } from '@/app/studio/_components/StudioLayoutChrome'
import { CodevalancheDurableRendererPreferencesMirror } from '@/app/studio/_components/CodevalancheDurableRendererPreferencesMirror'
import { useStaticStudioGuestChoice } from './StaticStudioRendererPreferencesGate'
import { staticApplicationRoute } from './staticPageRoutes'

/** Carry the explicit local choice through preflight without changing SSR. */
export function StaticStudioLayoutChrome(props: ComponentProps<typeof StudioLayoutChrome>) {
  const staticGuestChoice = useStaticStudioGuestChoice()
  const pathname = usePathname()
  if (staticApplicationRoute(pathname) === '/studio/settings') return props.children
  return <StudioLayoutChrome {...props} staticGuestChoice={staticGuestChoice}>
    <CodevalancheStudioPanelBoundary name="preferences-mirror"><CodevalancheDurableRendererPreferencesMirror /></CodevalancheStudioPanelBoundary>
    {props.children}
  </StudioLayoutChrome>
}
