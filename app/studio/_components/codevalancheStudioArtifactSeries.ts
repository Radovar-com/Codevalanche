import { artifactTableRows } from "../../../lib/codevalanche/workspace/workspaceArtifactsModel.ts"

const MAX_ROWS = 200
const MAX_COLUMNS = 50

export function readArtifactTable(content: string, path: string) {
  const csv = content.replace(/^\uFEFF/u, "")
  const tsv = path.toLowerCase().endsWith(".tsv")
  const directive = tsv ? null : /^sep=([,;])\r?\n/iu.exec(csv)
  const data = directive ? csv.slice(directive[0].length) : csv
  // Prefer comma for a CSV with ambiguous headers. Quoted separators stay inside cells.
  const separator = tsv ? "\t" : directive?.[1] ??
    (/^[^\n\r]*;/u.test(data) && artifactTableRows(data, ",", 1, 2)[0]?.length === 1 && artifactTableRows(data, ";", 1, 2)[0]?.length === 2 ? ";" : ",")
  // Read one extra row and column as overflow indicators, including for multiline fields.
  return projectArtifactTable(artifactTableRows(data, separator, MAX_ROWS + 1, MAX_COLUMNS + 1), separator === ";")
}

// A file remains the source of truth. Projection is bounded to the same window as the table.
export type ArtifactSort = { column: number; descending: boolean } | null
const normalize = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()

function numeric(cell: string, decimalComma: boolean) {
  const raw = cell.trim().replace(/%$/u, "").trimEnd()
  const text = decimalComma && /,\d{1,2}$/u.test(raw) ? raw.replace(",", ".") : raw
  // Do not guess thousands separators, dates, padded identifiers or currency.
  if (!/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(text)) return null
  const n = Number(text)
  return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : null
}

export function projectArtifactTable(source: string[][], decimalComma = false) {
  const visible = source.slice(0, MAX_ROWS)
  const columns = Math.min(MAX_COLUMNS, Math.max(0, ...visible.map(row => row.length)))
  const headers = Array.from({ length: columns }, (_, i) => source[0]?.[i] || String(i + 1))
  const rows = visible.slice(1).map((row, index) => {
    const cells = headers.map((_, col) => row[col] ?? "")
    return { index, cells, numbers: cells.map(cell => numeric(cell, decimalComma)), search: normalize(cells.join(" ")) }
  })
  const measures: number[] = []
  for (let col = 0; col < columns; col++) {
    const filled = rows.filter(r => r.cells[col].trim())
    if (filled.length && filled.every(r => r.numbers[col] !== null &&
      r.cells[col].trim().endsWith("%") === filled[0].cells[col].trim().endsWith("%"))) measures.push(col)
  }
  return { headers, rows, measures, truncated: source.length > MAX_ROWS || source.some(row => row.length > MAX_COLUMNS) }
}

export function visibleArtifactRows(view: ReturnType<typeof projectArtifactTable>, query: string, sort: ArtifactSort, locale: string) {
  const words = normalize(query).trim().split(/\s+/u)
  const rows = view.rows.filter(r => words.every(word => r.search.includes(word)))
  if (!sort) return rows
  const {column, descending} = sort
  const numbers = view.measures.includes(column)
  const collator = new Intl.Collator(locale, { sensitivity: "base", numeric: true })
  return rows.sort((a, b) => {
    const left = a.cells[column]?.trim(), right = b.cells[column]?.trim()
    if (!left || !right) return Number(!left) - Number(!right)
    const order = numbers ? a.numbers[column]! - b.numbers[column]! : collator.compare(left, right)
    return descending ? -order : order
  })
}

/** A common zero line makes negative values point left. Values are percentages of plot width. */
export function barRange(values: readonly number[], value: number) {
  const min = Math.min(0, ...values), span = Math.max(0, ...values) - min || 1
  const zero = Math.abs(min) / span * 100
  return { zero, start: zero + Math.min(0, value) / span * 100, width: Math.abs(value) / span * 100 }
}
