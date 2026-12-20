/** Capture protocol-only callback data before any config, storage or network await. */
export function takeWebRemoteOAuthCallback(
  location: Pick<Location, 'href' | 'pathname' | 'search' | 'hash'>,
  history: Pick<History, 'replaceState'>,
): string | null {
  const callback = location.pathname === '/oauth/callback' ? location.href : null
  if (callback || location.search || location.hash) history.replaceState(null, '', '/')
  return callback
}
