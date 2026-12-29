import { parseCodevalancheDiscoverReadmeTable, removeCodevalancheReadmeComments } from "./codevalancheDesktopLocalAiSectionHelpers"

/**
 * Minimal, dependency-free README rendering: headings, emphasis, inline code,
 * fenced code, lists and paragraphs. Deliberately NO images and NO raw HTML —
 * a model card must not make this settings pane load third-party content, so
 * anything beyond text formatting degrades to plain text.
 *
 * Every expression here takes time in proportion to the text, whatever the card holds: a mark that never closes
 * takes the rest in one match ("|$") and stays as written, instead of being looked for again from each mark.
 */
export function renderCodevalancheDiscoverReadme(markdown: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  const normalizedMarkdown = removeCodevalancheReadmeComments(markdown).replace(/<table\b[\s\S]*?(<\/table>|$)/gi, (tableMarkup, end: string) => {
    if (!end) return tableMarkup
    const table = parseCodevalancheDiscoverReadmeTable(tableMarkup)
    if (!table) return tableMarkup.replace(/<[^>]+>/g, "")
    const rows = [table.header, ...table.rows]
    return [
      `| ${rows[0]!.join(" | ")} |`,
      `| ${rows[0]!.map(() => "---").join(" | ")} |`,
      ...rows.slice(1).map((row) => `| ${row.join(" | ")} |`),
    ].join("\n")
  })
  const lines = normalizedMarkdown.replace(/\r\n/g, "\n").split("\n")
  let paragraph: string[] = []
  let list: string[] | null = null
  let codeBlock: string[] | null = null
  let tableLines: string[] | null = null
  let key = 0

  const flushParagraph = () => {
    if (paragraph.length === 0) return
    nodes.push(
      <p key={key++} className="text-platform-caption text-[var(--cv-fg-secondary)]">
        {renderInline(paragraph.join(" "))}
      </p>,
    )
    paragraph = []
  }
  const flushList = () => {
    if (!list || list.length === 0) { list = null; return }
    nodes.push(
      <ul key={key++} className="list-disc space-y-1 pl-4 text-platform-caption text-[var(--cv-fg-secondary)]">
        {list.map((item, index) => <li key={index}>{renderInline(item)}</li>)}
      </ul>,
    )
    list = null
  }
  const flushTable = () => {
    if (!tableLines || tableLines.length === 0) return
    const table = parseCodevalancheDiscoverReadmeTable(tableLines.join("\n"))
    if (table) {
      nodes.push(
        // A model card's benchmark table is wider than this pane. It scrolls
        // sideways inside its own frame; a cell never breaks inside a word
        // (owner, 20 Oct 2026: "Coding" and "Terminal-Bench" were stacked one
        // letter per line because the pane's word breaking reached the cells).
        <div key={key++} className="min-w-0 max-w-full overflow-x-auto rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)]">
          <table className="min-w-full border-collapse text-left text-platform-caption text-[var(--cv-fg-secondary)] [overflow-wrap:normal] [word-break:normal]" data-testid="local-ai-discover-readme-table">
            <thead className="bg-[var(--cv-bg)] text-[var(--cv-fg)]">
              <tr>{table.header.map((cell, index) => <th key={index} scope="col" className="whitespace-nowrap px-2 py-2 font-semibold">{renderInline(cell)}</th>)}</tr>
            </thead>
            <tbody>
              {table.rows.map((row, rowIndex) => (
                <tr key={rowIndex} className="border-t border-[var(--cv-border-subtle)]">
                  {row.map((cell, cellIndex) => (
                    <td key={cellIndex} className={cellIndex === 0
                      ? "whitespace-nowrap px-2 py-2 align-top font-medium text-[var(--cv-fg)]"
                      : "min-w-[var(--cv-size-codevalanche-local-ai-discover-readme-min-w)] whitespace-normal px-2 py-2 align-top"}>{renderInline(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
    } else {
      nodes.push(
        <p key={key++} className="text-platform-caption text-[var(--cv-fg-secondary)]">
          {renderInline(tableLines.join(" "))}
        </p>,
      )
    }
    tableLines = null
  }

  for (const line of lines) {
    if (codeBlock !== null) {
      if (/^```/.test(line.trim())) {
        nodes.push(
          <pre key={key++} className="overflow-x-auto rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] p-2 font-mono text-platform-caption text-[var(--cv-fg-secondary)]">
            {codeBlock.join("\n")}
          </pre>,
        )
        codeBlock = null
      } else {
        codeBlock.push(line)
      }
      continue
    }
    const trimmed = stripCodevalancheDiscoverReadmeHtml(line).trim()
    if (tableLines !== null && !/^\|/.test(trimmed)) flushTable()
    if (/^\|/.test(trimmed)) {
      flushParagraph(); flushList()
      tableLines = tableLines ?? []
      tableLines.push(trimmed)
      continue
    }
    if (/^```/.test(trimmed)) { flushParagraph(); flushList(); codeBlock = []; continue }
    if (trimmed === "") { flushParagraph(); flushList(); continue }
    const heading = trimmed.match(/^(#{1,6})\s+(\S.*)$/)
    if (heading) {
      flushParagraph(); flushList()
      const level = heading[1].length
      nodes.push(
        <p
          key={key++}
          className={
            level <= 2
              ? "pt-2 text-platform-body font-semibold text-[var(--cv-fg)]"
              : "pt-1 text-platform-caption font-semibold text-[var(--cv-fg)]"
          }
        >
          {renderInline(heading[2])}
        </p>,
      )
      continue
    }
    const listItem = trimmed.match(/^[-*+]\s+(\S.*)$/) ?? trimmed.match(/^\d+\.\s+(\S.*)$/)
    if (listItem) { flushParagraph(); list = list ?? []; list.push(listItem[1]); continue }
    if (/^\|/.test(trimmed) || /^>/.test(trimmed)) {
      // Tables and quotes degrade to monospace lines — readable, never broken.
      flushParagraph(); flushList()
      nodes.push(
        <p key={key++} className="overflow-x-auto whitespace-pre font-mono text-platform-caption text-[var(--cv-fg-muted)]">
          {trimmed.replace(/^>\s?/, "")}
        </p>,
      )
      continue
    }
    paragraph.push(trimmed)
  }
  flushParagraph()
  flushList()
  flushTable()
  if (codeBlock !== null) {
    nodes.push(
      <pre key={key++} className="overflow-x-auto rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] p-2 font-mono text-platform-caption">
        {(codeBlock as string[]).join("\n")}
      </pre>,
    )
  }
  return nodes
}

const README_HTML_ENTITIES: Readonly<Record<string, string>> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
}

/**
 * Model cards lean on raw HTML (centered logos, badges, line breaks). Images
 * and media go entirely, every other tag keeps only its text, so no markup
 * ever shows as plain text and nothing third-party loads.
 */
export function stripCodevalancheDiscoverReadmeHtml(line: string): string {
  if (!line.includes("<") && !line.includes("&")) return line
  return line
    .replace(/<(?:img|picture|source|video|audio|iframe|svg)\b[^>]*(>|$)/gi, (tag, end: string) => end ? "" : tag)
    .replace(/<\/(picture|video|audio|iframe|svg)>/gi, "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, "")
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, (entity) => README_HTML_ENTITIES[entity] ?? entity)
}

function renderInline(text: string): React.ReactNode[] {
  // Strip link/image syntax down to its text; render code/bold/italic spans.
  const withoutImages = text.replace(/!\[([^\]]*)(?:\]\([^)]*(\)|$)|\]|$)/g, (all, label: string, end?: string) => end ? label : all)
  const withPlainLinks = withoutImages.replace(/\[([^\]]+)(?:\]\([^)]*(\)|$)|\]|$)/g, (all, label: string, end?: string) => end ? label : all)
  const parts = withPlainLinks.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g)
  return parts.map((part, index) => {
    if (/^`[^`]+`$/.test(part)) {
      return (
        <code key={index} className="rounded-[var(--cv-radius-control)] bg-[var(--cv-bg)] px-1 font-mono text-platform-caption text-[var(--cv-fg-secondary)]">
          {part.slice(1, -1)}
        </code>
      )
    }
    if (/^\*\*[^*]+\*\*$/.test(part)) return <strong key={index}>{part.slice(2, -2)}</strong>
    if (/^\*[^*]+\*$/.test(part)) return <em key={index}>{part.slice(1, -1)}</em>
    return <span key={index}>{part}</span>
  })
}
