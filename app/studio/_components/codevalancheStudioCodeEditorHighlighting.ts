import { HighlightStyle } from "@codemirror/language"
import { tags } from "@lezer/highlight"

/**
 * f38 (21 Nov 2026): a file opened from the tree is coloured by
 * kind, the way every code editor shows it. Before, every keyword,
 * string, number and type wore the one accent colour, so the code read as
 * plain text. The colours are the app's own theme tokens, the ones the
 * assistant's code blocks already use, so they follow light and dark and the
 * chosen accent, keep the contrast those tokens are tuned for, and give way
 * to the system's colours in high-contrast mode.
 */
export const CODEVALANCHE_CODE_SYNTAX_COLORS = Object.freeze({
  keyword: "var(--codevalanche-purple)",
  string: "var(--cv-success)",
  literal: "var(--cv-warning)",
  function: "var(--codevalanche-blue)",
  type: "var(--ui-code-accent)",
  tag: "var(--cv-danger)",
  attribute: "var(--cv-info)",
  invalid: "var(--cv-danger)",
})

const c = CODEVALANCHE_CODE_SYNTAX_COLORS

export const codevalancheStudioCodeHighlighting = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword, tags.definitionKeyword, tags.operatorKeyword, tags.modifier, tags.self], color: c.keyword },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character, tags.attributeValue], color: c.string },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.unit, tags.constant(tags.variableName)], color: c.literal },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.macroName], color: c.function },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.standard(tags.typeName)], color: c.type },
  { tag: [tags.tagName, tags.angleBracket], color: c.tag },
  { tag: [tags.attributeName, tags.propertyName, tags.labelName], color: c.attribute },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "var(--ui-code-muted)", fontStyle: "italic" },
  { tag: [tags.meta, tags.processingInstruction, tags.punctuation, tags.separator, tags.bracket], color: "var(--ui-code-muted)" },
  { tag: [tags.operator, tags.variableName], color: "var(--ui-code-fg)" },
  { tag: [tags.heading, tags.strong], color: "var(--ui-code-fg)", fontWeight: "bold" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.link, color: "var(--ui-code-accent)", textDecoration: "underline" },
  { tag: tags.invalid, color: c.invalid },
])
