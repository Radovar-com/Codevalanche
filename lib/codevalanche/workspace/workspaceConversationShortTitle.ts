/**
 * A title taken from a prompt, cut where its first thought ends: "Reply only
 * OK. No tools, no" reads "Reply only OK". A full stop counts only before a
 * new sentence, so "e.g. this" and "1.1.84" stay whole; a colon counts only
 * after enough words to stand alone. Rules by punctuation, never by language.
 */
export function shortenWorkspaceConversationPromptTitle(title: string): string {
  const text = title.trim()
  const sentence = /^(.{8,}?)(?:[.!?…]+\s+(?=[\p{Lu}\p{Lo}])|[。！？]+(?=.))/u.exec(text)?.[1] ?? text
  const lead = /^(.{16,}?):\s/u.exec(sentence)?.[1]
  return (lead && lead.trim().split(/\s+/u).length >= 3 ? lead : sentence).trim()
}
