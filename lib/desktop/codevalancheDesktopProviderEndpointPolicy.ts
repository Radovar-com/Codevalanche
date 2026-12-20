import { getCodevalancheDesktopAiProviderDefinition } from "./codevalancheDesktopProviderCatalog.ts"

export function validateCodevalancheDesktopProviderBaseUrlOverride(
  providerId: string,
  baseUrlOverride: string | undefined,
): string | null {
  const trimmed = baseUrlOverride?.trim()
  if (!trimmed) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return `Provider "${providerId}" endpoint override must be a valid URL`
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `Provider "${providerId}" endpoint override must use http or https`
  }

  const providerDef = getCodevalancheDesktopAiProviderDefinition(providerId)
  if (providerDef?.kind.startsWith("local_") && !isCodevalancheDesktopLoopbackHostname(parsed.hostname)) {
    return `Local provider "${providerId}" endpoint override must point to localhost or a loopback address`
  }

  return null
}

function isCodevalancheDesktopLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "")
  if (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "0:0:0:0:0:0:0:1"
  ) {
    return true
  }

  const octets = normalized.split(".")
  if (octets.length !== 4) return false
  if (!octets.every(isDecimalIpv4Octet)) return false
  return octets[0] === "127"
}

function isDecimalIpv4Octet(value: string): boolean {
  if (!/^\d{1,3}$/.test(value)) return false
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 255
}
