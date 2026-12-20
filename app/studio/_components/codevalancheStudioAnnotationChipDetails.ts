/**
 * 1.1.36, bug 12 (Maintainer, 8 Nov 2026): what a marked element's chip and its
 * popover show, as the browser's own inspector names it. Pure: the composer
 * component only lays it out.
 *
 *  - the chip: the element's tag as markup (`<h3 />`) and its text;
 *  - the popover's first rows: Element, Component (when the page keeps React
 *    names), Text, Page, Size;
 *  - "Show N more details": Attributes, Selector (one step per line) and the
 *    computed styles a layout question turns on.
 *
 * Style names are CSS's own (`flex-direction`), never translated: they are
 * what the person would type in the stylesheet.
 */
import type { CodevalanchePreviewAnnotationChip } from "@/lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"

export type CodevalancheStudioAnnotationChipDetails = {
  /** `<h3 />` */
  readonly element: string
  readonly component: string | null
  readonly text: string | null
  readonly page: string | null
  /** `640 × 72` */
  readonly size: string
  readonly attributes: readonly { readonly name: string; readonly value: string }[]
  /** The selector, one step per line: `main\n> section\n> h3`. */
  readonly selector: string
  readonly styles: readonly { readonly name: string; readonly value: string }[]
  /** How many of Attributes, Selector, Computed styles have something to show. */
  readonly moreCount: number
}

/** In the order the browser's inspector leads with. */
const STYLE_ROWS = [
  ["display", "display"],
  ["position", "position"],
  ["flex-direction", "flexDirection"],
  ["justify-content", "justifyContent"],
  ["align-items", "alignItems"],
  ["width", "width"],
  ["height", "height"],
  ["margin", "margin"],
  ["padding", "padding"],
  ["font-size", "fontSize"],
  ["color", "color"],
  ["background", "backgroundColor"],
] as const

function clean(value: string | null | undefined): string | null {
  const text = (value ?? "").replace(/\s+/gu, " ").trim()
  return text ? text : null
}

/** `main > section:nth-of-type(2) > h3` → one step per line, each after its `>`. */
export function splitCodevalancheStudioAnnotationSelector(selector: string): string {
  return selector.split(/\s*>\s*/u).map((step) => step.trim()).filter(Boolean).join("\n> ")
}

export function describeCodevalancheStudioAnnotationChip(chip: Pick<CodevalanchePreviewAnnotationChip, "evidence" | "pageUrl">): CodevalancheStudioAnnotationChipDetails {
  const evidence = chip.evidence
  const tag = clean(evidence.tagName)?.toLowerCase() ?? "element"
  const attributes = (evidence.attributes ?? [])
    .map((attribute) => ({ name: clean(attribute?.name) ?? "", value: clean(attribute?.value) ?? "" }))
    .filter((attribute) => attribute.name)
  const style = evidence.style
  const styles = style
    ? STYLE_ROWS.flatMap(([name, key]) => {
      const value = clean(style[key] ?? null)
      return value ? [{ name, value }] : []
    })
    : []
  const selector = splitCodevalancheStudioAnnotationSelector(evidence.selector || "")
  return {
    element: `<${tag} />`,
    component: clean(evidence.component),
    text: clean(evidence.text) ?? clean(evidence.ariaLabel),
    page: clean(chip.pageUrl) ?? clean(evidence.pageRoute),
    size: `${Math.round(evidence.rect.width)} × ${Math.round(evidence.rect.height)}`,
    attributes,
    selector,
    styles,
    moreCount: (attributes.length > 0 ? 1 : 0) + (selector ? 1 : 0) + (styles.length > 0 ? 1 : 0),
  }
}
