/**
 * 8 Nov 2026: the Missions engine (Rust, `codevalanche-missions/src/views.rs`
 * `attention_item`) writes one English sentence per waiting agent, such as
 * "Tests waits for your approval or answer". The task row and the attention
 * block showed it as written, so a user reading the Romanian interface read English. The sentence
 * is a fixed form around the agent's title: the list renders it in the
 * reader's language. Any other label is shown as written.
 */
type MissionsAttentionLabel = Readonly<{
  key: "studio.mission.attention.asks" | "studio.mission.attention.silent"
  agent: string
}>

/** The English endings `attention_item` writes after the agent's title (kept in step by a test). */
export const MISSIONS_ATTENTION_ENDINGS = Object.freeze({
  asks: " waits for your approval or answer",
  silent: " stopped answering and waits for you",
} as const)

/** The localized form of a Missions attention label, or null when the label is not one. */
export function resolveMissionsAttentionLabel(item: { itemId: string; label: string }): MissionsAttentionLabel | null {
  if (!item.itemId.startsWith("missions:")) return null
  for (const [kind, ending] of Object.entries(MISSIONS_ATTENTION_ENDINGS) as [keyof typeof MISSIONS_ATTENTION_ENDINGS, string][]) {
    if (!item.label.endsWith(ending)) continue
    const agent = item.label.slice(0, -ending.length).trim()
    if (agent) return Object.freeze({ key: `studio.mission.attention.${kind}`, agent })
  }
  return null
}
