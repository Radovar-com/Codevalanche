'use client'

import { useMemo, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { AppRouterContext, type AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { staticStudioHistoryDestination } from './staticPageRoutes'

/** Keep the static page's bootstrap/stream owners across its query transitions. */
export function StaticStudioHistoryNavigation({ children }: { children: ReactNode }) {
  const router = useRouter()
  const scoped = useMemo<AppRouterInstance>(() => {
    const navigate = (method: 'push' | 'replace'): AppRouterInstance['push'] => (href, options) => {
      const destination = staticStudioHistoryDestination(window.location.href, href)
      if (!destination) { router[method](href, options); return }
      // Next patches the native History API to update useSearchParams and
      // Back/Forward state while retaining the current client component tree.
      if (method === 'push') window.history.pushState(null, '', destination)
      else window.history.replaceState(null, '', destination)
      if (options?.scroll !== false) window.scrollTo(0, 0)
    }
    return { ...router, push: navigate('push'), replace: navigate('replace') }
  }, [router])
  return <AppRouterContext.Provider value={scoped}>{children}</AppRouterContext.Provider>
}
