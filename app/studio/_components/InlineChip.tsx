import { Children, cloneElement, Fragment, isValidElement, type ComponentPropsWithoutRef, type ReactNode } from "react"

import {
  INLINE_CHIP_LABEL_CLASS,
  INLINE_PROSE_LINK_GLUE_CLASS,
  inlineChipClassName,
  type InlineChipFill,
  type InlineChipTone,
} from "@/lib/ui/inline-chip-styles"

/**
 * The shared inner structure of every inline token -- reference, attachment,
 * skill, mention, agent, link (P11).
 *
 * It exists so the label class is applied in ONE place. When each chip wrapped
 * its own label, truncation was a per-surface decision: the surface that forgot
 * `truncate` pushed its container wide instead of clipping, and the surface
 * that forgot the alignment reset sat a few pixels below its own icon.
 *
 *
 * Deliberately not "use client": no state, no handlers, so it renders on the
 * server and inside the desktop shell as well as in the client composer.
 */
export function InlineChipContent(props: { icon: ReactNode; label: ReactNode }) {
  return (
    <>
      {props.icon}
      <span className={INLINE_CHIP_LABEL_CLASS}>{props.label}</span>
    </>
  )
}

/**
 * The inner structure of a link in PROSE (item 7; `INLINE_PROSE_LINK_CLASS`):
 * the optional glyph, then the label as plain inline text that wraps with the
 * sentence. The glyph is glued to the label's first character so a line break
 * can never fall between them; the label's characters are unchanged (split
 * across two text nodes at most), so selecting and quoting the paragraph
 * reads the same words as the message body.
 */
export function InlineProseLinkContent(props: { icon?: ReactNode; label: ReactNode }) {
  if (!props.icon) return <>{props.label}</>
  return <>{glueIconToFirstCharacter(props.icon, props.label) ?? <>{props.icon}{props.label}</>}</>
}

/**
 * The label with the glyph glued to its first character, wherever that is: a
 * plain string, or the first text inside formatted markup -- `[`a.ts`](path)`
 * puts the label inside an inline code element, and the glyph then sits in
 * that element, before its first letter (review 12a). Null when the label's
 * first content holds no text to glue to.
 */
function glueIconToFirstCharacter(icon: ReactNode, label: ReactNode): ReactNode | null {
  if (typeof label === "string" || typeof label === "number") {
    const text = String(label)
    const first = Array.from(text)[0]
    if (!first) return null
    return (
      <>
        <span className={INLINE_PROSE_LINK_GLUE_CLASS}>{icon}{first}</span>
        {text.slice(first.length)}
      </>
    )
  }
  if (Array.isArray(label)) {
    const nodes = Children.toArray(label)
    const index = nodes.findIndex((node) => node !== "")
    if (index < 0) return null
    const glued = glueIconToFirstCharacter(icon, nodes[index])
    if (glued === null) return null
    return [...nodes.slice(0, index), <Fragment key="cv-prose-link-glued">{glued}</Fragment>, ...nodes.slice(index + 1)]
  }
  if (isValidElement<{ children?: ReactNode }>(label) && label.props.children !== undefined) {
    const glued = glueIconToFirstCharacter(icon, label.props.children)
    return glued === null ? null : cloneElement(label, undefined, glued)
  }
  return null
}

type InlineChipHostProps = Omit<ComponentPropsWithoutRef<"span">, "children"> & {
  icon: ReactNode
  label: ReactNode
  fill?: InlineChipFill
  tone?: InlineChipTone
  /** Set for a chip in a strip rather than in a line of text. */
  standalone?: boolean
  /** Trailing affordances -- a remove button, a staleness badge, a spinner. */
  children?: ReactNode
}

/**
 * The chip host. Every attribute a surface needs -- `title`, `role`,
 * `tabIndex`, the `data-*` a test reads it by, the handlers -- passes straight
 * through, so adopting the chip never costs a surface a behaviour it already
 * had. That is what a chip primitive gets refused for.
 */
export function InlineChip({
  icon,
  label,
  fill,
  tone,
  standalone,
  className,
  children,
  ...spanProps
}: InlineChipHostProps) {
  return (
    <span {...spanProps} className={inlineChipClassName({ fill, tone, standalone, className })}>
      <InlineChipContent icon={icon} label={label} />
      {children}
    </span>
  )
}
