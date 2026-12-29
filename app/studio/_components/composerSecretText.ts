import { secretShapeSource } from "../../../lib/codevalanche/redaction/secretShapes.ts"

// Use the product's full vendor lengths, never its shorter diagnostic thresholds.
// A generic sk- prefix is also used in prose and filenames. Require a known family
// or a long alphanumeric legacy key. Do not remove the start of a longer identifier.
const token = new RegExp(`(?<![A-Za-z0-9_])(?:${secretShapeSource()})(?![A-Za-z0-9_-])`, "gu")

function recognized(value: string) {
  return !value.startsWith("sk-") || /^sk-(?:(?:proj|svcacct|admin|ant|or)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{32,})$/u.test(value)
}

export function hasComposerSecret(text: string): boolean {
  for (const match of text.matchAll(token)) if (recognized(match[0])) return true
  return false
}

export function removeComposerSecrets(text: string) {
  return text.replace(token, value => recognized(value) ? "" : value)
}
