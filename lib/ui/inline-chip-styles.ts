/**
 * InlineChip -- the shared contract for composer tokens and their transcript
 * echo (P11, P15 section 18.2).
 *
 * WHY THIS FILE IS WRITTEN THE WAY IT IS. A chip styles module landed once
 * before (`b93e2a9e1`) and was correctly deleted (`2a80e6191`) because nothing
 * consumed it. `lib/ui/file-row-styles.ts` carries the same scar for the file
 * row. An unconsumed module is not free: it reads as the house style, so the
 * next author either adopts it into a surface it was never checked against, or
 * hand-writes the chip and now there are two vocabularies. Everything exported
 * here has a consumer in `CodevalancheStudioChatComposerAttachments.tsx` as of the
 * change that introduced it, and the class strings it replaced were deleted in
 * that same edit rather than left standing beside it.
 *
 * THE LINE-BOX INVARIANT. The chip base is `inline`, NOT `inline-flex`, with an
 * `inline-block` 1em icon beside an `inline-block` label. `inline-flex` is the
 * defect: it makes the chip an atomic inline-level box with its own inner
 * formatting context, which changes the strut of the line it sits on. A token
 * parsed out of what the user typed would then be a different height from the
 * text around it, and the caret visibly jumps the moment a chip is inserted.
 * Keeping the host `inline` is what lets a chip share one line box -- and one
 * caret strut -- with typed text. `ui-inline-chip.test.mts` fails if
 * `inline-flex` ever reaches the base.
 *
 * TAILWIND JIT TRAP. Tailwind v4 discovers classes by scanning source text
 * (`app/globals.css` allowlists `../lib`, so this file IS scanned). Any
 * arbitrary-value class must therefore appear here as a COMPLETE literal. A
 * class assembled at runtime from a template string -- the tone name
 * interpolated into a `text-*` arbitrary-value utility -- is never emitted into the
 * stylesheet and renders as unstyled text with no error anywhere. Every entry
 * below is spelled out in full for that reason, and `ui-inline-chip.test.mts`
 * fails if a template literal appears in this file.
 *
 * NO TAILWIND MERGE. This module is pure and dependency-free so `node --test`,
 * server components and the desktop shell can all import it. That rules out
 * `cn`/`twMerge`: a caller's `className` is appended, not merged, so two
 * conflicting utilities would both survive and CSS source order -- not class
 * order -- would decide which wins. The base therefore carries NO utility a
 * caller would need to override. In particular the truncation width cap lives
 * on the LABEL, not on the chip host, which is also why the two composer strips
 * stop disagreeing about it (they were 190px and 220px).
 *
 * Colours come from Codevalanche's own tokens, in the same families
 * `lib/ui/status-tone-styles.ts` already uses.
 */

/**
 * Gap between the icon and the label, and between a chip and whatever sits
 * beside it. One token for both so a chip cannot be tighter in the composer
 * than in the transcript.
 */
export const INLINE_CHIP_ICON_GAP_CLASS = "me-1"

/**
 * `text-left` is not decoration. When a chip host is a `<button>` -- an
 * openable file mention, a tappable link token -- the UA default is
 * `text-align: center`, which centres the second line of a wrapped label and
 * makes the chip read as a different component from its static twin.
 */
/**
 * `select-none` is right for a composer token — dragging across a chip in the
 * editor should move the caret, not start a text selection — and WRONG in
 * flowing prose.
 *
 * In a transcript paragraph, `user-select` inherits, so a `select-none` chip
 * punches a hole in the surrounding text: dragging across a sentence containing
 * a file link skips the link's words, `resolveStudioComposerQuoteSelectionOffsets`
 * then cannot locate the selection in the message body, and "Quote selection"
 * silently never appears for any paragraph containing a link. A feature
 * disappears and nothing reports an error.
 *
 * The prose case therefore OMITS `select-none` rather than overriding it with
 * `select-text`. Overriding works only while Tailwind happens to emit
 * `select-text` after `select-none` — same-group utilities are ordered by the
 * framework's own registration, not by the order they appear in the class
 * attribute — so an override is a bet on a stylesheet detail no test can see.
 * Not composing the class in the first place cannot lose that race.
 *
 * Both are spelled out in full rather than composed from a shared fragment.
 * A template literal here would be a class string the JIT never sees whole,
 * which is the defect the "complete source literal" pin in
 * `ui-inline-chip.test.mts` exists to catch — and it caught exactly this
 * during integration. The duplication is deliberate; the pin in
 * `ui-adoption-inline-chip-transcript.test.mts` asserts the two differ by
 * `select-none` and nothing else, so they cannot drift apart.
 */
export const INLINE_CHIP_BASE_CLASS =
  "inline mx-1 select-none text-left align-baseline font-medium text-platform-caption"

/** The prose variant: identical geometry, selection left to the paragraph. */
export const INLINE_CHIP_SELECTABLE_BASE_CLASS =
  "inline mx-1 text-left align-baseline font-medium text-platform-caption"

/**
 * The STANDALONE variant, for a strip of chips that is not a line of text: the
 * composer's attachment and reference rows.
 *
 * This is the one place `inline-flex` is correct, and the line-box invariant
 * above is exactly why. That invariant protects a chip parsed out of what the
 * user TYPED — it has to share a line box, and a caret strut, with the text
 * around it. A chip in a strip shares its line with nothing: there is no caret
 * there, so there is no strut to preserve, and staying `inline` costs three
 * defects instead.
 *
 * An `inline` chip is a non-atomic inline box, so the line breaker is free to
 * split it BETWEEN its icon and its label. A wrapped attachment row then paints
 * half a pill — left border, icon, no label — at the end of one line and the
 * remainder at the start of the next, which reads as a clipped container rather
 * than as one chip that wrapped. `inline-flex` makes the chip atomic: it moves
 * to the next line whole, or not at all.
 *
 * It also fixes what `align-baseline` cannot. A chip in a strip holds an icon
 * badge, a truncating label, and sometimes a spinner and a remove button — four
 * boxes of different heights that a baseline cannot line up, because the
 * baseline of an overflow-hidden inline-block is its bottom margin edge.
 * `items-center` centres them; `align-middle` centres the chip itself on the
 * strip's line.
 *
 * `leading-5` is the third fix and the least obvious. The STRIP sets
 * `leading-8` so two wrapped rows of INLINE pills cannot overlap — vertical
 * padding on an inline box does not grow its line box. An inline-flex chip is
 * an atomic box that grows the line on its own, but it still INHERITS that
 * 32px line-height into its own text, which is what made a row of 12px labels
 * 42px tall. Owning the line-height locally keeps the strip's wrapping and
 * drops the chip to the height of what is actually in it.
 *
 * The percentage cap includes the two outer 2px margins. At narrow widths a
 * stale marker and a remove button may otherwise overflow the strip even when
 * the label itself respects its 220px cap. Only the standalone host is capped;
 * flowing prose keeps the original inline box and selection contract.
 *
 * The BASE stays `inline`. `ui-inline-chip.test.mts` pins that, and pins that
 * this variant is the only exception.
 */
const INLINE_CHIP_STANDALONE_BASE_CLASS =
  "inline-flex max-w-[calc(100%-0.5rem)] items-center mx-1 select-none text-left align-middle font-medium text-platform-caption leading-[1.5]"

export const INLINE_CHIP_FILLS = ["plain", "soft"] as const
export type InlineChipFill = (typeof INLINE_CHIP_FILLS)[number]

export const INLINE_CHIP_TONES = ["accent", "neutral", "danger"] as const
export type InlineChipTone = (typeof INLINE_CHIP_TONES)[number]

/**
 * `plain` sits in the text flow with no surface of its own -- the in-composer
 * look. `soft` is the tinted pill used where the token is a standalone object:
 * the reference and attachment strips, and the echo of a sent token.
 */
const INLINE_CHIP_FILL_CLASS: Record<InlineChipFill, string> = {
  plain: "",
  // The height holds a standalone (inline-flex) pill to the 24px control; an inline pill ignores it and keeps its padding.
  soft: "h-[var(--cv-control-sm)] rounded-full border px-2 py-1 shadow-sm",
}

const INLINE_CHIP_TONE_TEXT_CLASS: Record<InlineChipTone, string> = {
  accent: "text-[var(--ui-info)]",
  neutral: "text-[var(--codevalanche-neutral-800)]",
  danger: "text-[var(--ui-danger)]",
}

/** Border + background for `soft`, kept in the same family as the tone text. */
const INLINE_CHIP_TONE_SOFT_SURFACE_CLASS: Record<InlineChipTone, string> = {
  accent:
    "border-[color-mix(in_srgb,var(--ui-info)_34%,var(--ui-border-subtle))] bg-[color-mix(in_srgb,var(--ui-info)_14%,var(--ui-bg-surface))]",
  neutral: "border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)]",
  danger:
    "border-[var(--ui-danger)] bg-[color-mix(in_srgb,var(--ui-danger)_14%,var(--ui-bg-surface))]",
}

/**
 * `shrink-0` is the load-bearing class here, for the same reason it is in
 * `FILE_ROW_ICON_CLASS`: a long label must eat the ellipsis, never the glyph.
 * It is inert while the chip is `inline` and becomes decisive the moment a chip
 * is placed inside a flex row, which is the arrangement that squeezes icons.
 *
 * `size-[1em]` rather than a fixed `h-3 w-3`: the chip inherits the surrounding
 * font size, so a user at the maximum chat font gets a glyph that grew with the
 * text instead of a 12px dot beside 20px letters.
 */
export const INLINE_CHIP_ICON_CLASS =
  "me-1 inline-block size-[var(--cv-icon)] shrink-0 align-middle"

/**
 * `align-middle`, not `align-baseline`. `truncate` sets `overflow: hidden`, and
 * the baseline of an overflow-hidden inline-block is its bottom margin edge --
 * so a baseline-aligned label drops several pixels below the icon beside it,
 * and only for the chips whose text happens to be long enough to clip.
 */
export const INLINE_CHIP_LABEL_CLASS =
  "inline-block max-w-[220px] truncate align-middle"

/**
 * Line box for a ROW of `soft` chips (the composer's reference and attachment
 * strips). Vertical padding on an inline box does not grow the line box, so
 * without an explicit line-height the painted pills of two wrapped rows overlap
 * each other. One token for every such strip so the rows cannot drift apart.
 */
export const INLINE_CHIP_STRIP_CLASS = "leading-8"

/**
 * A strip that belongs to a message. Two things go wrong when such a strip is
 * a line of inline boxes: a chip keeps 4px on each side (so two chips sit 8px
 * apart), which pulls the row 4px inside the edge of the bubble or the answer
 * it belongs to; and a chip on a 32px line sits on the baseline, not in the
 * middle, at a fraction of a pixel. As a flex row the strip is exactly as tall
 * as a chip, takes the end margins back, and wraps with 8px between rows. The
 * caller adds `justify-end` for the owner's side.
 */
export const INLINE_CHIP_STRIP_FLUSH_CLASS = "-mx-1 flex flex-wrap gap-y-2"

/**
 * THE PROSE LINK. Item 7 (owner, 7 Oct 2026): a file or page an agent names
 * in its answer is a word in a sentence, not a token. Drawn as a `soft` pill
 * with a bordered badge and an `inline-block` truncating label, it broke the
 * paragraph it sat in: the label is an atomic box, so a long path jumped to
 * the next line whole, leaving its badge (and half the pill's border) at the
 * end of the previous one -- "icon on one line, text on the next".
 *
 * So a link in prose is accent-coloured TEXT: `inline`, no border, no
 * surface, no padding, no width cap, no truncation. Its label wraps like the
 * words around it, and a path with no break opportunity may break anywhere
 * rather than overflow. The underline appears on hover, so the sentence reads
 * calmly at rest. Selection is left to the paragraph (no `select-none`, see
 * `INLINE_CHIP_SELECTABLE_BASE_CLASS`), and the font size is inherited so a
 * link in a heading or a list keeps that text's size.
 */
export const INLINE_PROSE_LINK_CLASS =
  "inline align-baseline font-medium text-[var(--ui-info)] [overflow-wrap:anywhere] underline-offset-2 hover:underline"

/**
 * The optional glyph in front of a prose link: one text-sized icon on the
 * text's own baseline (`-0.125em` centres a 1em glyph on lowercase letters),
 * with no badge around it.
 */
export const INLINE_PROSE_LINK_ICON_CLASS = "me-1 inline-block size-[var(--cv-icon)] shrink-0 align-[-0.2em]"

/**
 * Keeps the glyph on the same line as the label's first character -- the one
 * break a reader must never see -- while the rest of the label wraps freely.
 */
export const INLINE_PROSE_LINK_GLUE_CLASS = "whitespace-nowrap"

/**
 * A composer chip that opens a preview of what it carries: an attached file,
 * an element marked in the Browser panel (owner report 18, 2026-10-07: the
 * annotation chip opened nothing and did not look like the attachment chip
 * beside it). The host is `relative` so the remove action sits ON the chip,
 * revealed on hover or focus, instead of reserving a column of dead width.
 */
export const COMPOSER_PREVIEW_CHIP_CLASS = "cv-interactive cv-composer-attachment-chip group/attachment relative py-0 pe-2 outline-none transition"
export const COMPOSER_PREVIEW_CHIP_OPENABLE_CLASS = "cursor-pointer hover:border-[var(--codevalanche-teal)]/40 hover:bg-[var(--ui-bg-surface-hover)] focus-visible:border-[var(--codevalanche-teal)] focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/20"
export const COMPOSER_PREVIEW_CHIP_REMOVE_CLASS = "cv-composer-attachment-remove absolute end-1 top-1/2 inline-flex size-[var(--cv-icon-lg)] shrink-0 -translate-y-1/2 items-center justify-center rounded-full bg-[var(--ui-bg-surface)] text-[var(--ui-text-muted)] opacity-0 shadow-sm transition hover:text-[var(--ui-danger)] focus-visible:opacity-100 disabled:pointer-events-auto disabled:cursor-not-allowed group-hover/attachment:opacity-100 group-focus-within/attachment:opacity-100"

function joinInlineChipClasses(parts: readonly (string | null | undefined)[]): string {
  return parts.filter((part): part is string => Boolean(part && part.trim())).join(" ")
}

/**
 * Builds a chip class from the base plus a fill and a tone. Both default, so an
 * unspecified variant renders as the in-composer token rather than as nothing.
 * Every `fill` x `tone` pair is total, which is what stops an unmapped variant
 * from silently rendering as unstyled text.
 */
export function inlineChipClassName(options?: {
  fill?: InlineChipFill
  tone?: InlineChipTone
  className?: string
  /**
   * Set for a chip that sits in SELECTABLE PROSE rather than in the composer.
   * Omits `select-none` instead of overriding it — see the note on
   * `INLINE_CHIP_SELECTABLE_BASE_CLASS` for why an override is a bet on
   * Tailwind's emission order that no test can observe.
   */
  selectable?: boolean
  /**
   * Set for a chip in a STRIP rather than in a line of text. Makes the chip an
   * atomic, vertically centred box — see INLINE_CHIP_STANDALONE_BASE_CLASS.
   * Wins over `selectable`: a strip chip is not in prose, so there is no
   * paragraph selection for it to preserve.
   */
  standalone?: boolean
}): string {
  const fill = options?.fill ?? "plain"
  const tone = options?.tone ?? "accent"
  return joinInlineChipClasses([
    options?.standalone
      ? INLINE_CHIP_STANDALONE_BASE_CLASS
      : options?.selectable ? INLINE_CHIP_SELECTABLE_BASE_CLASS : INLINE_CHIP_BASE_CLASS,
    INLINE_CHIP_TONE_TEXT_CLASS[tone],
    INLINE_CHIP_FILL_CLASS[fill],
    fill === "soft" ? INLINE_CHIP_TONE_SOFT_SURFACE_CLASS[tone] : null,
    options?.className,
  ])
}

/**
 * Agent tokens (`@alias`) carry colour, not just an icon, so a delegated task
 * stays recognisable at a glance in a long transcript.
 *
 * These are inline `style` values, NOT Tailwind classes -- a class per palette
 * entry would have to survive the JIT as a complete literal, and the palette is
 * indexed at runtime.
 *
 * The colour is derived from the alias itself, never stored per agent, so the
 * composer and the transcript cannot disagree and there is no name to keep in
 * sync.
 *
 * THE PALETTE is six hues 60 degrees apart on the perceptual (OKLCH) wheel, all
 * at lightness 0.66 and chroma 0.15, so no agent's tag reads louder than
 * another's; the tint behind each is the same colour at 15%. The literals are
 * `codevalancheHueColor(0.66, 0.15, hue)` for hues 265, 325, 145, 205, 85 and 25,
 * written out because this module stays dependency-free; `ui-inline-chip.test.mts`
 * recomputes them.
 */
export interface AgentChipColor {
  readonly bg: string
  readonly text: string
}

/**
 * Used for an absent or blank alias. Never `undefined`: an undefined colour
 * renders as an uncoloured chip, which reads as a different kind of token
 * rather than as a missing value.
 */
export const DEFAULT_AGENT_CHIP_COLOR: AgentChipColor = {
  bg: "rgb(188 137 0 / 0.15)",
  text: "rgb(188 137 0)",
}

export const AGENT_CHIP_COLORS: readonly AgentChipColor[] = [
  { bg: "rgb(100 142 237 / 0.15)", text: "rgb(100 142 237)" },
  { bg: "rgb(191 111 196 / 0.15)", text: "rgb(191 111 196)" },
  { bg: "rgb(78 169 84 / 0.15)", text: "rgb(78 169 84)" },
  { bg: "rgb(0 171 189 / 0.15)", text: "rgb(0 171 189)" },
  DEFAULT_AGENT_CHIP_COLOR,
  { bg: "rgb(223 104 98 / 0.15)", text: "rgb(223 104 98)" },
]

/**
 * FNV-1a, 32-bit. Chosen because it is a fixed arithmetic function of the
 * bytes: it cannot drift between a Node test, a server render and the browser
 * the way an insertion-order counter or a seeded generator would, so the same
 * alias lands on the same palette entry in the composer and in the transcript
 * echo of the message it was sent in.
 */
function hashAgentAlias(alias: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < alias.length; index += 1) {
    hash ^= alias.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/**
 * Normalised before hashing: `@Fable`, `Fable` and ` fable ` are one agent to
 * the user, so they must be one colour. Without this the same delegation reads
 * as two different agents depending on how the alias reached the chip.
 */
export function resolveAgentChipColor(alias: string | null | undefined): AgentChipColor {
  const normalized = (alias ?? "").trim().replace(/^@/, "").toLowerCase()
  if (normalized.length === 0) return DEFAULT_AGENT_CHIP_COLOR
  return AGENT_CHIP_COLORS[hashAgentAlias(normalized) % AGENT_CHIP_COLORS.length]
}
