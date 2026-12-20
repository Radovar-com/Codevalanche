/** Native aliases canonicalize before hydration; also normalize restored URLs. */
export function staticApplicationRoute(pathname: string | null): string {
  const route = (pathname ?? '').replace(/\/+$/u, '').replace(/\.html$/u, '')
  return route === '/index' || !route ? '/' : route
}

export function staticPageNeedsStudioPreferences(pathname: string | null): boolean {
  return staticApplicationRoute(pathname) === '/studio'
}

/** Query state is loaded by the static bootstrap, so it needs no new RSC tree. */
export function staticStudioHistoryDestination(currentHref: string, href: string): string | null {
  try {
    const current = new URL(currentHref)
    const target = new URL(href, current)
    return current.pathname === '/studio' && target.pathname === '/studio'
      && current.origin === target.origin && !target.username && !target.password
      && current.hash === target.hash && current.search !== target.search ? target.href : null
  } catch { return null }
}

/** Same ordered bookmark parameters as app/studio/settings/page.tsx. */
export function staticSettingsDestination(query: URLSearchParams): string {
  const params = new URLSearchParams()
  for (const key of ['workspaceId', 'conversationId', 'project']) {
    const values = query.getAll(key)
    const value = values.join(',')
    if (value) params.set(key, value)
  }
  return params.size ? `/studio?${params}` : '/studio'
}
