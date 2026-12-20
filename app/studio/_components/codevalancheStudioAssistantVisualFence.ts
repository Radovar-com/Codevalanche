import type { Nodes, Root } from "mdast"

import type { CodevalancheLiveVisualKind } from "@/lib/desktop/codevalancheDesktopLiveVisualFrame"

/**
 * WHICH FENCES BECOME A LIVE VISUAL, AND WHEN.
 *
 * A block tagged `html`, `svg`, `mermaid`, or `compare` is eligible to render
 * as a visual only once its closing fence has
 * arrived. A streaming answer reaches the renderer one chunk at a time and
 * CommonMark treats an unclosed fence as code to the end of the message, so
 * the frame would otherwise be rebuilt for every chunk of a half-written page
 * -- the flicker the owner's brief rules out. A finished message whose fence
 * never closed (a stopped run) stays code for the same reason: it is not the
 * document the model meant to draw.
 *
 * "Closed" is read from the source text the parser was given, because the
 * syntax tree cannot tell the two apart: both are a `code` node. One more
 * case hides there: while a message streams, the display projection CLOSES a
 * dangling fence itself so the partial block renders calmly
 * (`balanceStreamingMarkdown` in `chatMessageMarkdown.ts`). That synthetic
 * fence is always the last line of the text, so while streaming a block that
 * ends where the text ends is not yet known to be closed; it is drawn once
 * more text follows it or the message finishes.
 */

/** The `data-*` property the `pre` renderer reads off its `code` child. */
export const CODEVALANCHE_STUDIO_FENCE_COMPLETE_PROPERTY = "data-cv-fence-complete"

export function resolveCodevalancheStudioLiveVisualKind(className: unknown): CodevalancheLiveVisualKind | null {
  if (typeof className !== "string") return null
  const language = /(?:^|\s)language-([A-Za-z]+)(?:\s|$)/u.exec(className)?.[1]?.toLowerCase()
  return language === "html" || language === "svg" || language === "mermaid" ? language : null
}

/**
 * True when a fenced block's raw source ends with a closing fence of the same
 * character, at least as long as the opening one (CommonMark 4.5). Container
 * prefixes (`>` of a quote, a list item's indentation) are skipped on both.
 */
export function isCodevalancheStudioClosedMarkdownFence(raw: string): boolean {
  const lines = raw.split(/\r?\n/u)
  if (lines.length < 2) return false
  const opening = /^[ \t>]*(`{3,}|~{3,})/u.exec(lines[0]!)
  const closing = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/u.exec(lines[lines.length - 1]!)
  if (!opening || !closing) return false
  return closing[1]![0] === opening[1]![0] && closing[1]!.length >= opening[1]!.length
}

export type CodevalancheStudioAssistantFenceCompletionOptions = {
  /** The message is still streaming: its last block may carry a synthetic closing fence. */
  readonly streaming?: boolean
}

/** Marks each closed visual fence so incomplete code stays unrendered. */
export function remarkCodevalancheAssistantFenceCompletion(options: CodevalancheStudioAssistantFenceCompletionOptions = {}) {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value)
    const settledEnd = options.streaming ? source.trimEnd().length : Number.POSITIVE_INFINITY
    const pending: Nodes[] = [tree]
    while (pending.length) {
      const node = pending.pop()!
      if (node.type === "code") {
        const isVisual = node.lang?.toLowerCase() === "compare"
          || resolveCodevalancheStudioLiveVisualKind(node.lang ? `language-${node.lang}` : "") !== null
        const start = node.position?.start.offset
        const end = node.position?.end.offset
        if (
          isVisual && start !== undefined && end !== undefined && end < settledEnd
          && isCodevalancheStudioClosedMarkdownFence(source.slice(start, end))
        ) {
          node.data = {
            ...node.data,
            hProperties: { ...node.data?.hProperties, dataCvFenceComplete: "true" },
          }
        }
        continue
      }
      if ("children" in node) pending.push(...(node.children as Nodes[]))
    }
    return tree
  }
}
