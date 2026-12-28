"use client"

import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"

/**
 * Rendered view for markdown files opened in the Files panel.
 *
 * Deliberately plain: this renders workspace files, so it must not run the
 * spec-macro pipeline MarkdownView uses for authored specs.
 */
export function CodevalancheStudioFileMarkdownPreview(input: { content: string; scrollRef?: (node: HTMLDivElement | null) => void }) {
  return (
    <div
      ref={input.scrollRef} data-testid="codevalanche-studio-file-markdown-preview"
      className="min-h-0 flex-1 overflow-auto px-8 py-6"
    >
      <div className="mx-auto w-full max-w-[var(--cv-size-file-markdown-preview-max-w)]">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            h1: ({ children }) => (
              <h1 className="mb-4 text-2xl font-semibold tracking-tight text-[var(--cv-fg)]">{children}</h1>
            ),
            h2: ({ children }) => (
              <h2 className="mt-8 mb-3 text-xl font-semibold tracking-tight text-[var(--cv-fg)]">{children}</h2>
            ),
            h3: ({ children }) => (
              <h3 className="mt-6 mb-2 text-base font-semibold text-[var(--cv-fg)]">{children}</h3>
            ),
            p: ({ children }) => (
              <p className="mb-4 text-platform-body text-[var(--cv-fg-secondary)]">{children}</p>
            ),
            ul: ({ children }) => (
              <ul className="mb-4 list-disc space-y-1 pl-4 text-[var(--cv-fg-secondary)]">{children}</ul>
            ),
            ol: ({ children, start }) => (
              <ol start={start} className="mb-4 list-decimal space-y-1 pl-4 text-[var(--cv-fg-secondary)]">{children}</ol>
            ),
            li: ({ children }) => <li className="text-platform-body">{children}</li>,
            blockquote: ({ children }) => (
              <blockquote className="mb-4 border-l border-[var(--cv-border)] pl-4 text-[var(--cv-fg-muted)]">
                {children}
              </blockquote>
            ),
            a: ({ href, children }) => (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-[var(--codevalanche-teal)] underline underline-offset-4"
              >
                {children}
              </a>
            ),
            code: ({ children }) => (
              <code className="rounded-[var(--cv-radius-control)] bg-[var(--cv-surface-raised)] px-2 py-0 font-mono text-[length:var(--cv-text-file-markdown-preview-text)] text-[var(--cv-fg)]">
                {children}
              </code>
            ),
            pre: ({ children }) => (
              <pre className="mb-4 overflow-x-auto rounded-lg bg-[var(--ui-code-bg)] p-4 text-[var(--ui-code-fg)]">
                {children}
              </pre>
            ),
            table: ({ children }) => (
              <div className="mb-4 overflow-x-auto rounded-lg border border-[var(--cv-border-subtle)]">
                <table className="min-w-full border-collapse text-sm">{children}</table>
              </div>
            ),
            th: ({ children }) => (
              <th className="border-b border-[var(--cv-border-subtle)] px-3 py-2 text-left text-xs font-semibold uppercase tracking-[var(--cv-tracking-eyebrow)] text-[var(--cv-fg)]">
                {children}
              </th>
            ),
            td: ({ children }) => (
              <td className="border-b border-[var(--cv-border-subtle)] px-3 py-2 align-top text-[var(--cv-fg-secondary)]">
                {children}
              </td>
            ),
            hr: () => <hr className="my-6 border-[var(--cv-border-subtle)]" />,
          }}
        >
          {input.content}
        </ReactMarkdown>
      </div>
    </div>
  )
}
