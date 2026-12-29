const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&#39;": "'", "&#x27;": "'", "&amp;": "&" }

/** A rendered attribute or text as written: every entity read once, so `&amp;lt;` is `&lt;` and not `<`. */
export function unescapeMarkup(text: string): string {
  return text.replace(/&(?:lt|gt|quot|amp|#39|#x27);/gu, entity => ENTITIES[entity]!)
}

/** What a person reads of rendered markup: the text between its tags. */
export function markupText(html: string, between = ""): string {
  return unescapeMarkup(html.split(/<[^>]*>/u).join(between))
}
