// What makes a translation acceptable. The same rules judge a machine, a
// contributor and us.
const PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g
const TAG = /<\/?[a-z][^>]*>/gi
const CODE = /\[CV-[A-Z0-9-]+\]/g

const isPlural = (text) => typeof text === "object" && text !== null
const formsOf = (text) => (isPlural(text) ? Object.values(text) : [text])
const found = (text, pattern) => [...new Set(formsOf(text).flatMap((form) => [...String(form).matchAll(pattern)].map((match) => match[0])))].sort()
export const placeholdersOf = (text) => found(text, PLACEHOLDER).map((name) => name.slice(1, -1))

export const pluralCategoriesOf = (formattingLocale) => new Intl.PluralRules(formattingLocale).resolvedOptions().pluralCategories

/** Every reason to refuse `text` as the translation of `english`; empty when it is fine. */
export function problemsOf(english, text, { formattingLocale, maxChars } = {}) {
  if (text === undefined) return ["missing"]
  if (isPlural(english) !== isPlural(text)) return [isPlural(english) ? "needs plural forms" : "must be one sentence, not plural forms"]
  const problems = []
  const forms = formsOf(text)
  if (forms.some((form) => typeof form !== "string" || !form.trim())) return ["empty"]
  if (isPlural(text)) {
    const allowed = new Set([...pluralCategoriesOf(formattingLocale), "other"])
    const unknown = Object.keys(text).filter((category) => !allowed.has(category))
    if (!("other" in text)) problems.push('plural form "other" is missing')
    if (unknown.length) problems.push(`plural forms this language does not have: ${unknown.join(", ")}`)
  }
  for (const [name, pattern] of [["placeholders", PLACEHOLDER], ["tags", TAG], ["codes", CODE]]) {
    const wanted = found(english, pattern).join(" ")
    const got = found(text, pattern).join(" ")
    if (wanted !== got) problems.push(`${name}: expected ${wanted || "none"}, found ${got || "none"}`)
  }
  if (maxChars) {
    const longest = Math.max(...forms.map((form) => [...form].length))
    if (longest > maxChars) problems.push(`${longest} characters, the control fits ${maxChars}`)
  }
  return problems
}
