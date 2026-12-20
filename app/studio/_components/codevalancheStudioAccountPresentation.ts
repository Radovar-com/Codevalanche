const FRIENDLY_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const OPAQUE_PREFIX_PATTERN = /^(?:acc|acct|account|org|team|user|usr|conn|profile)[_:-][a-z0-9_-]{8,}$/iu

export function resolveCodevalancheStudioFriendlyAccountLabel(driverId: string, alias: string | null | undefined): string {
  const neutral = driverId === "codex"
    ? formatCodevalancheStudioAccountLabel("Codex")
    : driverId === "anthropic-cli"
      ? formatCodevalancheStudioAccountLabel("Claude")
      : driverId === "zai-plan" ? formatCodevalancheStudioAccountLabel("ZCode") : studioT("studio.control.connectedAccount")
  const trimmed = typeof alias === "string" ? alias.trim() : ""
  if (!trimmed || /^default account$/iu.test(trimmed)) return neutral
  if (FRIENDLY_EMAIL_PATTERN.test(trimmed)) return trimmed
  if (UUID_PATTERN.test(trimmed) || OPAQUE_PREFIX_PATTERN.test(trimmed)) return neutral
  if (trimmed.length > 32 && !/\s/u.test(trimmed)) return neutral
  if ((trimmed.match(/\d/gu) ?? []).length >= 4) return neutral
  return /\p{L}{2}/u.test(trimmed) ? trimmed : neutral
}
import { formatCodevalancheStudioAccountLabel } from "../../../lib/localization/codevalancheStudioControlLocalization.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
