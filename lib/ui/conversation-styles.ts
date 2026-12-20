/**
 * The conversation contract (UI library, 16 Nov 2026).
 *
 * A chat used to be assembled from pieces that each chose their own text
 * size, grey, radius, padding and gap: answers at 12 px beside cards at 14,
 * three card widths, eight radii, seven ways to say "show more". These class
 * lists are the only vocabulary a chat row uses, so two rows cannot drift.
 * The values are the `--cv-chat-*` tokens in app/styles/ui-tokens.css.
 *
 * TEXT HAS TWO VOICES.
 *  - What someone says is `CHAT_TEXT_CLASS`: an answer, the owner's own
 *    words, the words inside a card. It is the chat size the person chose in
 *    Settings (14 px by default), the size the composer already types in.
 *  - What the app notes about it is `CHAT_META_CLASS`: a time, a duration,
 *    a count, one event line, a trace row. One step smaller and muted, so
 *    the notes never read louder than the words.
 * A name (a card's title, an agent in a sentence) is the text around it in
 * semibold, never another size.
 */

/** What someone says: answers, the owner's bubble, words inside a card. */
export const CHAT_TEXT_CLASS = "text-platform-body leading-[calc(22/14)] text-[var(--cv-fg)]"

/** A card's or a section's name: the text's size, semibold. */
export const CHAT_TITLE_CLASS = "text-platform-body font-semibold leading-[calc(22/14)] text-[var(--cv-fg)]"

/** What the app notes: time, duration, counts, event lines, trace rows. */
export const CHAT_META_CLASS = "text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]"

export const CHAT_EVENT_LINE_INSET_CLASS = "py-[var(--cv-space-1)]"

/** A name inside a note ("Checkout page finished"): the note's size, the text's ink. */
export const CHAT_META_NAME_CLASS = "font-medium text-[var(--cv-fg)]"

/** The one card of a conversation: full column width, one radius, one padding. */
export const CHAT_CARD_CLASS =
  "min-w-0 rounded-[var(--cv-chat-radius)] border border-[var(--cv-border-subtle)] bg-[var(--cv-chat-surface)] px-[var(--cv-chat-card-pad-x)] py-[var(--cv-chat-card-pad-y)]"

/**
 * An icon in front of a line (a card's header, an event line): a box one
 * line tall and one icon wide, so the icon sits on the first line's middle
 * however long the words run, and every icon stands on the same vertical.
 */
export const CHAT_ICON_CLASS = "flex h-[1lh] w-[var(--cv-chat-icon)] shrink-0 items-center justify-center"

/** A note at the end of a line of text (a card header's time): the note's voice, on the text's line. */
export const CHAT_LINE_END_CLASS = "flex h-[1lh] shrink-0 items-center"
