export type CodevalancheLocalBrowserReachabilityTarget = {
  origin: string
  hosts: readonly ("127.0.0.1" | "::1")[]
  port: number
}

/** Only literal loopback authorities are admitted; URL-normalized aliases are not. */
export function parseCodevalancheLocalBrowserReachabilityTarget(
  value: string,
): CodevalancheLocalBrowserReachabilityTarget | null {
  if (value.length > 4096 || /[\u0000-\u0020\u007f]/.test(value)) return null
  const authority = /^(https?):\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?(?=[/?#]|$)/i.exec(value)
  if (!authority) return null
  try {
    const url = new URL(value)
    if (url.username || url.password || !["http:", "https:"].includes(url.protocol)) return null
    const host = authority[2].toLowerCase()
    if (url.hostname.toLowerCase() !== host) return null
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return {
      origin: url.origin,
      hosts: host === "localhost" ? ["127.0.0.1", "::1"] : host === "[::1]" ? ["::1"] : ["127.0.0.1"],
      port,
    }
  } catch {
    return null
  }
}
