/** Preserve letters/digits from every alphabet and limit complete code points. */
export function normalizeCodevalancheAvatarInitials(value: unknown, maxLength = 3): string {
  if (typeof value !== "string") return ""
  const text = value.normalize("NFC").replace(/[^\p{L}\p{N}]/gu, "").toUpperCase()
  return Array.from(text).slice(0, maxLength).join("")
}
