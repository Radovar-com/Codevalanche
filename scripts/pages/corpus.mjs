import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"

export function pages() {
  const root = resolve("docs/mockups")
  return readdirSync(root, { recursive: true }).filter(f => f.endsWith("-light.html")).sort().map(f => ({
    file: f, light: readFileSync(resolve(root, f), "utf8"), dark: readFileSync(resolve(root, f.replace(/-light\.html$/, "-dark.html")), "utf8"),
  }))
}

// A report with headings and paragraphs. Use equal byte sizes for the original and the revision.
export function report(kib, broad = false) {
  const header = "<!doctype html><html><head><title>Quarterly report</title></head><body><main>"
  const footer = "</main></body></html>"
  const section = i => `<section><h2>Overview of region ${i}</h2><p>Quarterly expenditure of the regional team for travel and administrative costs was 1200 EUR.</p><p>Purchases have been reviewed by the local team before publication.</p></section>\n`
  let previous = header
  for (let i = 0; previous.length + section(i).length + footer.length <= kib * 1024; i++) previous += section(i)
  previous = previous.padEnd(kib * 1024 - footer.length) + footer
  const index = previous.indexOf("1200", previous.length >> 1)
  const revised = previous.slice(0, index) + "1350" + previous.slice(index + 4)
  return [previous, broad ? revised.replace("Overview", "Analysis").replace(/publication\./g, (s, i) => i > previous.length - 230 ? "publication!" : s) : revised]
}
