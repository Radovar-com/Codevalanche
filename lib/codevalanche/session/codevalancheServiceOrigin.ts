export function resolveFeedbackServiceOrigin(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null
  try {
    const url = new URL(raw.trim())
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null
    return url.origin
  } catch { return null }
}

/** The hosted origin is operator-configured. A native sidecar may instead
 * accept its exact loopback origin only under the real signed-cookie launcher.
 * Development/test mode alone is never evidence of native ownership. */
export function isTrustedProductAccountMutationOrigin(request: Request, config: Readonly<Record<string, string | undefined>>): boolean {
  const origin = request.headers.get('origin')
  if (!origin) return false
  try {
    const configured = config.CODEVALANCHE_WEB_AUTH_ORIGIN ? new URL(config.CODEVALANCHE_WEB_AUTH_ORIGIN) : null
    if (configured && !configured.username && !configured.password && !configured.search && !configured.hash
      && configured.protocol === 'https:' && origin === configured.origin) return true
    if (config.CODEVALANCHE_IDENTITY_ADAPTER !== 'desktop-cookie' || !config.CODEVALANCHE_DESKTOP_LAUNCH_TOKEN) return false
    const target = new URL(request.url)
    return target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
      && !target.username && !target.password && origin === target.origin
  } catch { return false }
}
