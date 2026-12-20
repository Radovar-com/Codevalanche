import {
  buildCodevalanchePreviewAnnotationTurnDisplay,
  readCodevalanchePreviewAnnotationTurnPromptDisplay,
} from "./workspacePreviewAnnotationChips.ts"

/**
 * Annotation turns sent BEFORE annotations became chips in the chat composer
 * (2026-09-25) were written as evidence walls or as a compact summary with
 * technical fields ("Route: /", "Source binding: app/page.tsx [route_inferred]
 * selector=h1", "Visual context: 1 attached image."). Those turns are already
 * in people's transcripts, persisted as the prompt or as the display prompt.
 *
 * This reads every shape they were stored in and answers with the chip display
 * form new turns use: the words the person wrote, then one `[n] label` line
 * per element. The transcript renders that as the message and its chips, so an
 * old turn and a new one look the same and neither shows selectors, routes or
 * source bindings. Answers null for any other prompt (including a turn
 * already in display form).
 *
 * A chip turn is stored as the prompt its agent received (the words, then each
 * element's page, route, selector, box, styles and source file): a native
 * harness is given the turn's display text as the turn itself, so the text
 * that is stored is the text that carries the context. It reads back the same
 * way (`readCodevalanchePreviewAnnotationTurnPromptDisplay`).
 *
 * Shapes read, single element and batch alike, full or compact:
 * - the chip turn's prompt: the words, then each `[n] <el>` with its `- key: value` data lines
 *   (#160), or, before #160, `The person marked ...:` and `[n] <el>` with its `- Route:` lines;
 * - `Preview annotation: <el>` / `Page annotation: <el>` with `Requested change:` or `Note:`;
 * - `User annotated this element: <el> at x=.., y=...` (the oldest form);
 * - `Preview annotations: N pins` / `Page annotations: N pins`, each `Pin n: <el>`
 *   followed by `- Requested change:` / `- Note:`, or compacted to `Pin n: <el> - <words>`;
 * - any of the above after a leading `Page: <url>` line (native tabs, D4).
 */
export function formatPreviewAnnotationPromptForTimeline(prompt: string) {
  const chipTurn = readCodevalanchePreviewAnnotationTurnPromptDisplay(prompt)
  if (chipTurn !== null) return chipTurn
  const lines = prompt.replace(/\r\n?/g, "\n").trim().split("\n")
  const body = /^Page:\s*\S/.test(lines[0] ?? "") ? lines.slice(1) : lines
  return formatLegacyBatch(body) ?? formatLegacySingle(body)
}

function formatLegacySingle(lines: readonly string[]) {
  const first = lines[0] ?? ""
  const modern = first.match(/^(?:Preview|Page) annotation:\s*(\S.*)$/i)
  const legacy = first.match(/^User annotated this element:\s*(.+?)(?:\s+at\s+x=\d+,\s*y=\d+)?\.\s*$/i)
  const label = (modern?.[1] ?? legacy?.[1])?.trim()
  if (!label) return null
  const words = lines.slice(1)
    .map((line) => line.match(/^(?:Requested change|Note):\s*(.*)$/i)?.[1])
    .find((value): value is string => value !== undefined)
  if (words === undefined) return null
  return buildCodevalanchePreviewAnnotationTurnDisplay({ message: words, chips: [{ label }] })
}

function formatLegacyBatch(lines: readonly string[]) {
  if (!/^(?:Preview|Page) annotations:\s*\d+\s+pins?$/i.test(lines[0] ?? "")) return null
  const pins: Array<{ label: string; words: string }> = []
  let current: { label: string; words: string } | null = null
  for (const line of lines.slice(1)) {
    const pin = line.match(/^Pin \d+:\s*(.*)$/)
    if (pin) {
      // The compact form carried the words on the pin's own line.
      const compact = pin[1].match(/^([a-z][a-z0-9-]*(?: ".*?")?) - (.+)$/)
      current = compact ? { label: compact[1], words: compact[2].trim() } : { label: pin[1].trim(), words: "" }
      pins.push(current)
      continue
    }
    const words = line.match(/^-\s*(?:Requested change|Note):\s*(.*)$/i)
    if (current && words) current.words = words[1].trim()
  }
  if (pins.length === 0 || pins.some((pin) => !pin.label || !pin.words)) return null
  return buildCodevalanchePreviewAnnotationTurnDisplay({
    message: pins.map((pin, index) => `${index + 1}. ${pin.words}`).join("\n"),
    chips: pins,
  })
}
