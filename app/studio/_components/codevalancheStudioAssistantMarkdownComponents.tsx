import type { ComponentType, ReactNode } from "react"
import type { Components } from "react-markdown"
import { AssistantCallout, assistantHeading, AssistantTaskCheckbox } from "./CodevalancheStudioAssistantBlocks"
import { CodevalancheStudioAssistantAnchorLink } from "./CodevalancheStudioAssistantLinkDecor"
import { CodevalancheStudioAssistantLiveVisual } from "./CodevalancheStudioAssistantLiveVisual"
import { CodevalancheStudioAssistantTable } from "./CodevalancheStudioAssistantTable"
import { CodevalancheStudioAssistantParagraph } from "./CodevalancheStudioChatMessageView"
import { CODEVALANCHE_AGENT_MENTION_HREF, CodevalancheStudioProjectsAgentMention } from "./CodevalancheStudioProjectsAgentMention.tsx"
import { CODEVALANCHE_STUDIO_FENCE_COMPLETE_PROPERTY } from "./codevalancheStudioAssistantVisualFence"

export function extractTextFromReactNode(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(extractTextFromReactNode).join("")
  if (node && typeof node === "object" && "props" in node) {
    const props = (node as { props?: { children?: ReactNode } }).props
    return extractTextFromReactNode(props?.children)
  }
  return ""
}

function hasMarkdownClass(className: unknown, token: string): boolean {
  return typeof className === "string" && className.split(/\s+/).includes(token)
}

export function createCodevalancheStudioAssistantMarkdownComponents({
  AssistantLink,
  AssistantMarkdownImage,
  AssistantCompareBlock,
  AssistantCodeBlock,
}: {
  AssistantLink: ComponentType<{ href?: string; children?: ReactNode; line?: unknown }>
  AssistantMarkdownImage: ComponentType<{ src?: unknown; alt?: unknown }>
  AssistantCompareBlock: ComponentType<{ code: string; children: ReactNode }>
  AssistantCodeBlock: ComponentType<{ children: ReactNode; className?: string }>
}): Components {
  return {
    // A quote, or a GitHub alert drawn as a callout (`chatMessageMarkdownStructure.ts`).
    blockquote: ({ children, ...props }) => (
      <AssistantCallout alert={(props as Record<string, unknown>)["data-cv-alert"]}>{children}</AssistantCallout>
    ),
    // Real heading levels, each with its in-message anchor; the footnotes'
    // label keeps its visually-hidden class.
    h1: assistantHeading("h1"),
    h2: assistantHeading("h2"),
    h3: assistantHeading("h3"),
    h4: assistantHeading("h4"),
    h5: assistantHeading("h5"),
    h6: assistantHeading("h6"),
    img: ({ src, alt }) => <AssistantMarkdownImage src={src} alt={alt} />,
    p: CodevalancheStudioAssistantParagraph,
    strong: ({ children }) => (
      <strong className="font-semibold text-[var(--cv-fg)]">{children}</strong>
    ),
    ul: ({ children, className }) => {
      const isTaskList = hasMarkdownClass(className, "contains-task-list")
      return (
        <ul className={isTaskList ? "cv-agent-list mb-3 list-none space-y-1 ps-0 last:mb-0" : "cv-agent-list mb-3 list-disc space-y-1 ps-6 marker:text-[var(--cv-fg-muted)] last:mb-0"}>
          {children}
        </ul>
      )
    },
    ol: ({ children, start }) => (
      <ol start={start} className="cv-agent-list mb-3 list-decimal space-y-1 ps-6 marker:text-[var(--cv-fg-muted)] last:mb-0">{children}</ol>
    ),
    // `id` is a footnote's target; it is unique to the message.
    li: ({ children, className, id }) => {
      const isTaskItem = hasMarkdownClass(className, "task-list-item")
      return <li dir="auto" id={id} className={isTaskItem ? "flex items-start gap-2 ps-0" : "ps-0"}>{children}</li>
    },
    // A same-message link (a table of contents, a footnote and its way back)
    // scrolls inside the message; every other link keeps `AssistantLink`'s routing.
    a: ({ href, children, id, ...props }) => {
      const data = props as Record<string, unknown>
      // An agent the coordinator names: its live link (owner, 30 Oct 2026). Outside a coordinator it is plain text.
      const agent = href ? CODEVALANCHE_AGENT_MENTION_HREF.exec(href)?.[1] : undefined
      if (agent) return <CodevalancheStudioProjectsAgentMention conversationId={agent}>{children}</CodevalancheStudioProjectsAgentMention>
      return href?.startsWith("#") ? (
        <CodevalancheStudioAssistantAnchorLink href={href} id={id} footnoteRef={data["data-footnote-ref"] !== undefined}
          footnoteBackref={data["data-footnote-backref"] !== undefined} describedBy={data["aria-describedby"] as string | undefined}
          label={data["aria-label"] as string | undefined}>{children}</CodevalancheStudioAssistantAnchorLink>
      ) : <AssistantLink href={href} line={data["data-cv-line"]}>{children}</AssistantLink>
    },
    // Inline code, always. Whether a fence is a BLOCK is not this element's
    // question to answer — see `pre` below.
    code: ({ children }) => (
      <code dir="ltr" className="cv-agent-inline-code break-words rounded-[var(--cv-radius-control)] bg-[var(--cv-chat-surface)] px-1 py-0 font-mono text-platform-label leading-none text-[var(--cv-fg)]">
        {children}
      </code>
    ),
    /**
     * A fenced block, whether or not it declared a language.
     *
     * In markdown, `pre` IS the block. Asking the parent instead of guessing from
     * the `language-*` class (which an untagged fence does not have) cannot get
     * it wrong, and the untagged fence gets the same frame -- copy included.
     */
    pre: ({ children }) => {
      const codeChild = Array.isArray(children) ? children[0] : children
      const codeProps = (codeChild as { props?: { className?: string; children?: ReactNode; [CODEVALANCHE_STUDIO_FENCE_COMPLETE_PROPERTY]?: unknown } } | null)?.props
      const code = extractTextFromReactNode(codeProps?.children)
      if (codeProps?.[CODEVALANCHE_STUDIO_FENCE_COMPLETE_PROPERTY] === "true" && /(?:^|\s)language-compare(?:\s|$)/iu.test(codeProps.className ?? "")) {
        return <AssistantCompareBlock code={code}><AssistantCodeBlock className={codeProps.className}>{code}</AssistantCodeBlock></AssistantCompareBlock>
      }
      // A closed `html`/`svg`/`mermaid` fence is drawn; every other block is the code block.
      return (
        <CodevalancheStudioAssistantLiveVisual
          className={codeProps?.className}
          code={code}
          complete={codeProps?.[CODEVALANCHE_STUDIO_FENCE_COMPLETE_PROPERTY] === "true"}
        >
          <AssistantCodeBlock className={codeProps?.className}>
            {codeProps?.children ?? children}
          </AssistantCodeBlock>
        </CodevalancheStudioAssistantLiveVisual>
      )
    },
    del: ({ children }) => (
      <del className="text-[var(--cv-fg-muted)]">{children}</del>
    ),
    // Drawn, not native: the platform's box has no contrast on a dark surface.
    input: ({ checked, type }) => (type === "checkbox" ? <AssistantTaskCheckbox checked={Boolean(checked)} /> : null),
    table: ({ children }) => <CodevalancheStudioAssistantTable>{children}</CodevalancheStudioAssistantTable>,
    thead: ({ children }) => (
      <thead className="bg-[var(--cv-chat-surface)]">{children}</thead>
    ),
    tbody: ({ children }) => (
      <tbody className="divide-y divide-[var(--cv-border-subtle)]">{children}</tbody>
    ),
    tr: ({ children }) => <tr className="align-top">{children}</tr>,
    // `style` carries a column's `:---:` / `---:` alignment.
    th: ({ children, style }) => (
      <th dir="auto" style={style} className="border-e border-[var(--cv-border-subtle)] px-3 py-2 text-start font-semibold text-[var(--cv-fg)] last:border-e-0">
        {children}
      </th>
    ),
    td: ({ children, style }) => (
      <td dir="auto" style={style} className="border-e border-[var(--cv-border-subtle)] px-3 py-2 align-top text-[var(--cv-fg)] last:border-e-0">
        {children}
      </td>
    ),
  }
}
