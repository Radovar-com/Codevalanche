// Parsing keeps only the last occurrence of a JSON key. Count members before
// and after parsing so even a duplicate in a nested receipt cannot hide a refusal.
// Leave transport and JSON syntax errors to the existing retry/reconcile path.
export async function readControlReceipt(response: Response): Promise<unknown> {
  const text = await response.text()
  let members = 0
  const value: unknown = JSON.parse(text, (_key: string, item: unknown) => {
    if (item && typeof item === "object" && !Array.isArray(item)) members += Object.keys(item).length
    return item
  })
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++
    else if (text[i] === '"') quoted = !quoted
    else if (!quoted && text[i] === ":" && --members < 0) return null
  }
  return members === 0 ? value : null
}
