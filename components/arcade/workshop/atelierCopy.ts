import { arcadeShell } from "../i18n.ts"

export const ideaLimit = 600

export function atelierCopy(locale: string) {
  return arcadeShell(locale).atelier
}
