/** HTML maxLength counts UTF-16 units. Match a Rust chars().take(max) boundary. */
export function limitUnicodeScalars(text: string, max: number): string {
  if (text.length <= max) return text
  let end = 0, count = 0
  for (const point of text) {
    if (count === max) break
    end += point.length
    count++
  }
  return text.slice(0, end)
}

export type ScalarLimitedField = Pick<HTMLInputElement, "value" | "selectionEnd" | "setSelectionRange">

/** The value a full field keeps after typing or pasting. As with maxLength, only the new
 * text is shortened: whatever stood after the caret stays, and so does the caret's place. */
export function limitTypedScalars(field: ScalarLimitedField, max: number): string {
  const text = field.value
  if (limitUnicodeScalars(text, max) === text) return text
  const caret = field.selectionEnd ?? text.length
  const after = limitUnicodeScalars(text.slice(caret), max)
  const before = limitUnicodeScalars(text.slice(0, caret), max - [...after].length)
  field.value = before + after
  field.setSelectionRange(before.length, before.length)
  return before + after
}
