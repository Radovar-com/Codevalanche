/** Preserve the existing UTF-16 size budget without splitting a code point. */
export function codevalancheSafeUtf16End(text: string, requestedEnd: number): number {
  const end = Math.min(text.length, Math.max(0, Number.isNaN(requestedEnd) ? 0 : Math.trunc(requestedEnd)))
  if (end > 0 && end < text.length) {
    const previous = text.charCodeAt(end - 1), next = text.charCodeAt(end)
    if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) return end - 1
  }
  return end
}

export function truncateCodevalancheText(text: string, maxUnits: number): string {
  return text.slice(0, codevalancheSafeUtf16End(text, maxUnits))
}

/** An owned diagnostic excerpt names omitted characters; it is not a directive. */
export function excerptCodevalancheText(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text
  const head = truncateCodevalancheText(text, Math.max(0, maxUnits - 48))
  const marker = `\n[… ${text.length - head.length} characters omitted]`
  return head + truncateCodevalancheText(marker, Math.max(0, maxUnits - head.length))
}
