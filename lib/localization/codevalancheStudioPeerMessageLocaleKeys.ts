/**
 * Messaging between conversations (30 Oct 2026): the line a message leaves in
 * each chat, the opening row of the turn it woke, and the chat menu's
 * "Copy chat link". Spread into `codevalancheStudioLocaleKeys.ts` as one block.
 */
export const CODEVALANCHE_STUDIO_PEER_MESSAGE_LOCALE_KEYS = [
  "studio.peerMessage.from",
  "studio.peerMessage.to",
  "studio.peerMessage.woke",
  "studio.peerMessage.wokeBody",
  "studio.peerMessage.copyLink",
  "studio.peerMessage.results",
  "studio.peerMessage.resultsBody",
] as const

/** The placeholders each of these messages carries, exactly. */
export const CODEVALANCHE_STUDIO_PEER_MESSAGE_PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = {
  "studio.peerMessage.from": ["title"],
  "studio.peerMessage.to": ["title"],
  "studio.peerMessage.woke": ["title"],
  "studio.peerMessage.wokeBody": ["title"],
  "studio.peerMessage.resultsBody": ["count"],
}
