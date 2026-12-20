import { maskProviderTokenShapes, secretShapeSource } from "../codevalanche/redaction/secretShapes.ts"

const DIRECT_TOKEN_PATTERNS = [new RegExp(`\\b(?:${secretShapeSource()})`, "gu")]

/**
 * Masks terminal text before it crosses into another surface, including restored scrollback.
 */

export function redactCodevalancheDesktopTerminalText(command: string): string {
  let redacted = command

  // 1.1.70 Astra #8 (same rule as the updater): a Basic credential is as secret as a Bearer one.
  const bearerAuthorizationRegex = /(\bAuthorization[ \t]*:[ \t]*(?:Bearer|Basic)[ \t]+)[A-Za-z0-9\-._~+/]+=*/gi
  redacted = redacted.replace(bearerAuthorizationRegex, "$1<redacted>")

  const assignmentRegex = /\b([A-Z][A-Z0-9_]{0,}(?:_KEY|_TOKEN|_SECRET|_API_KEY|_API_TOKEN|_PASSWORD|_PASS|_PWD)\s*=)\s*(?:'[^']*'|"[^"]*"|\S+)/gi
  redacted = redacted.replace(assignmentRegex, "$1<redacted>")

  redacted = maskProviderTokenShapes(redacted, DIRECT_TOKEN_PATTERNS, "<redacted>")

  const powershellEnvRegex = /(\$env:[A-Z][A-Z0-9_]{4,}\s*=)\s*(?:'[^']*'|"[^"]*"|\S+)/gi
  redacted = redacted.replace(powershellEnvRegex, "$1<redacted>")

  const exportRegex = /(\bexport\s+[A-Z][A-Z0-9_]{4,}\s*=)\s*(?:'[^']*'|"[^"]*"|\S+)/gi
  redacted = redacted.replace(exportRegex, "$1<redacted>")

  return redacted
}
