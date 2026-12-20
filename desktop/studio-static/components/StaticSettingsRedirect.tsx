'use client'

import { useLayoutEffect } from 'react'
import { useSearchParams } from 'next/navigation'
import { staticSettingsDestination } from './staticPageRoutes'

export function StaticSettingsRedirect() {
  const query = useSearchParams()
  useLayoutEffect(() => { window.location.replace(staticSettingsDestination(new URLSearchParams(query.toString()))) }, [query])
  return null
}
