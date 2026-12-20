import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"

/**
 * The placeholder titles a conversation can be born with, shown in the
 * interface language.
 *
 * A side chat is stored as "Side chat", and a task created before the
 * language arrived as "New task": both are the app's own words, not names
 * anybody chose, yet the list drew them in English in every language. The
 * STORED title is left exactly as it is -- renames, the first-prompt title and
 * the harness title all keep reading and replacing it -- and only what the
 * person sees is translated.
 */
const PLACEHOLDER_TITLE_KEYS = {
  "New task": "studio.core.newTask",
  "New conversation": "studio.core.newConversation",
  "Side chat": "studio.panes.sideChat",
} as const

export function isCodevalancheStudioPlaceholderConversationTitle(title: string): boolean {
  return Object.prototype.hasOwnProperty.call(PLACEHOLDER_TITLE_KEYS, title)
}

export function displayCodevalancheStudioConversationTitle(title: string): string {
  const key = Object.prototype.hasOwnProperty.call(PLACEHOLDER_TITLE_KEYS, title)
    ? PLACEHOLDER_TITLE_KEYS[title as keyof typeof PLACEHOLDER_TITLE_KEYS]
    : null
  return key ? studioT(key) : title
}

/**
 * A side chat's name as Claude shows it (owner, 2 Nov 2026): "btw: " and its
 * first question. Until its first question names it, it shows the plain
 * "Side chat" placeholder. Only what the person sees carries the mark: the
 * stored title stays the first prompt's (or the harness's) own.
 */
export function displayCodevalancheStudioSideChatTitle(title: string): string {
  if (isCodevalancheStudioPlaceholderConversationTitle(title)) return displayCodevalancheStudioConversationTitle(title)
  return studioT("studio.panes.sideChat.btwTitle", { title })
}

/** A conversation's name in a list: a side chat (a fork marked `sideChat`) carries its "btw: " mark. */
export function displayCodevalancheStudioListedConversationTitle(conversation: { title: string; sideChat?: boolean; forkedFromConversationId?: string | null }): string {
  return conversation.sideChat === true && conversation.forkedFromConversationId
    ? displayCodevalancheStudioSideChatTitle(conversation.title)
    : displayCodevalancheStudioConversationTitle(conversation.title)
}
