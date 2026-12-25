'use client'

import type { ComponentProps } from 'react'
import { usePathname } from 'next/navigation'
import { StudioLayoutChrome } from '@/app/studio/_components/StudioLayoutChrome'
import { useStaticStudioGuestChoice } from './StaticStudioRendererPreferencesGate'
import { staticApplicationRoute } from './staticPageRoutes'

/** Carry the explicit local choice through preflight without changing SSR. */
export function StaticStudioLayoutChrome(props: ComponentProps<typeof StudioLayoutChrome>) {
  const staticGuestChoice = useStaticStudioGuestChoice()
  const pathname = usePathname()
  if (staticApplicationRoute(pathname) === '/studio/settings') return props.children
  return <StudioLayoutChrome {...props} staticGuestChoice={staticGuestChoice} />
}
