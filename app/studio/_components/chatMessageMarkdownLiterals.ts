import type { Html, Nodes, Root } from "./chatMessageMarkdownRemark.ts"

// Raw details can contain Markdown that will only become code or links in
// the structure pass. Keep the unmasked HTML paired by node, including
// quotes and list items where Markdown has already removed line prefixes.
const originalHtml = new WeakMap<Html, string>()
export const originalFlowSource = (node: Html) => originalHtml.get(node)

// The pre-pass cannot know whether indentation opens a block or whether
// escaped parentheses are part of a URL. Recover those fields from the same
// parser before the structure and workspace-link passes change positions.
export function remarkCodevalancheAssistantMathLiterals(
  this: { parse: (value: string) => unknown },
  options: { source: string | null },
) {
  const source = options.source
  if (!source || !/\\[([]/u.test(source)) return
  return (tree: Root) => {
    const masked = new Map<number, Nodes>()
    const visit = (root: Root, original: boolean) => {
      const stack: Nodes[] = [root]
      while (stack.length) {
        const node = stack.pop()!
        if ("children" in node) for (const child of node.children) stack.push(child)
        const offset = node.position?.start.offset
        if (offset === undefined) continue
        if (!original) {
          if ((node.type === "code" || node.type === "inlineCode" || node.type === "html") && node.value.includes("$$")
            || "url" in node && (node.url.includes("$$") || node.title?.includes("$$"))) {
            masked.set(offset, node)
          }
          continue
        }
        const target = masked.get(offset)
        if (!target || target.type !== node.type || target.position?.end.offset !== node.position?.end.offset) continue
        if ((target.type === "code" || target.type === "inlineCode") && (node.type === "code" || node.type === "inlineCode")) {
          target.value = node.value
        } else if (target.type === "html" && node.type === "html" && target.value.length === node.value.length) {
          originalHtml.set(target, node.value)
        } else if ("url" in target && "url" in node) {
          target.url = node.url
          target.title = node.title
        }
      }
    }
    visit(tree, false)
    if (masked.size) visit(this.parse(source) as Root, true)
  }
}
