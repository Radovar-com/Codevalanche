import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { AI_KINDS, CODES, SCREENS, STEPS } from "../../supabase/error-reports/functions/codevalanche-error-reports/validation.mjs"

const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
const quoted = (text: string | undefined, quote: string) =>
  [...(text ?? "").matchAll(new RegExp(`${quote}([^${quote}]+)${quote}`, "gu"))].map((match) => match[1])

/** The app keeps its lists to itself; they are read from its source, like the shell's and the table's. */
const catalog = read("lib/codevalanche/errorReports/codevalancheErrorReportCatalog.ts")
const listed = (name: string) => quoted(catalog.match(new RegExp(`const CODEVALANCHE_ERROR_REPORT_${name} = \\[([^\\]]*)\\]`, "u"))?.[1], '"')
const page = { code: listed("CODES"), screen: listed("SCREENS"), step: listed("STEPS"), ai: listed("AI_KINDS") }

test("the service takes exactly the lists the app builds a report from", () => {
  for (const list of Object.values(page)) assert.ok(list.length > 0)
  assert.deepEqual({ code: CODES, screen: SCREENS, step: STEPS, ai: AI_KINDS }, page)
})

test("the shell and the table hold the same lists", () => {
  const shell = read("desktop/src-tauri/src/native_route_error_reports.rs")
  const table = read("supabase/error-reports/migrations/202611090001_error_reports.sql")
  for (const [field, constant] of [["code", "CODES"], ["screen", "SCREENS"], ["step", "STEPS"], ["ai", "AI_KINDS"]] as const) {
    assert.deepEqual(quoted(shell.match(new RegExp(`pub const ${constant}: &\\[&str\\] = &\\[([^\\]]*)\\]`, "u"))?.[1], '"'), page[field], `shell ${field}`)
    assert.deepEqual(quoted(table.match(new RegExp(`check \\(${field} in \\(([^)]*)\\)`, "u"))?.[1], "'"), page[field], `table ${field}`)
  }
})
