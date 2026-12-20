// Codevalanche Super Regression — the one report.
//
// Emits a machine-readable JSON record and a human Markdown/HTML rendering of
// the SAME record, so the two can never disagree. The Markdown is generated
// from the JSON, never written alongside it.
//
// The verdict rule, stated once here so it is not re-invented per caller:
//   NO-GO if any requested level failed, or if any test failed that the
//          baseline does not already know about.
//   GO    otherwise -- but a GO always carries its caveats (levels that could
//          not run, vacuous files, known-red tests) in the summary line. A GO
//          that hides what it could not check is the failure mode this whole
//          system exists to remove.

import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"

import { NON_BLOCKING_OUTCOMES, OUTCOMES, reportedStatus } from "./levels.mjs"

export function decideVerdict(record) {
  const blocking = []
  for (const level of record.levels) {
    if (level.outcome === OUTCOMES.fail || level.outcome === OUTCOMES.regression) {
      blocking.push({ kind: "level-failed", level: level.id, detail: level.reason ?? null })
    }
  }

  // GO must rest on POSITIVE evidence, not merely on the absence of bad news.
  // Without this, three shipped paths printed GO having executed nothing at all:
  // a mistyped --level matched no level and `superreg:mobile` has no branch that
  // can ever return pass. Each exited 0. A requested level
  // that did not pass is now a block, whatever the reason it did not pass.
  const requested = record.requestedLevels ?? []
  for (const levelId of requested) {
    const level = record.levels.find((candidate) => candidate.id === levelId)
    if (!level) {
      blocking.push({ kind: "level-missing", level: levelId,
        detail: "requested but never evaluated" })
      continue
    }
    if (level.outcome !== OUTCOMES.pass) {
      // BLOCKED blocks too. A level the run could not evaluate is not a level
      // that passed, and letting it through is how "GO" came to mean "nothing
      // bad was printed" instead of "the evidence is there".
      blocking.push({ kind: "level-not-passed", level: levelId,
        detail: `${reportedStatus(level.outcome)}${level.reason ? ` — ${level.reason}` : ""}` })
    }
  }
  if (requested.length === 0) {
    blocking.push({ kind: "nothing-requested",
      detail: "no level was requested, so this run is evidence of nothing" })
  }

  // A file that was already red and now HANGS is not "known-red". Its failure
  // count reads as 1, which is below almost every baselined count, so without
  // this it slid through as a caveat.
  const expectedTimeouts = new Set(record.baseline?.timedOutAtCut ?? [])
  for (const timeout of record.timeouts ?? []) {
    if (!expectedTimeouts.has(timeout.file)) {
      blocking.push({ kind: "new-timeout", file: timeout.file,
        detail: "timed out, and was not timing out when the baseline was cut" })
    }
  }
  for (const regression of record.newFailures ?? []) {
    blocking.push({ kind: "new-failure", file: regression.file, detail: regression.title })
  }
  for (const file of record.vacuousFileList ?? []) {
    blocking.push({ kind: "vacuous-test-file", file,
      detail: "exited successfully without executing a passing assertion" })
  }
  if (record.baseline?.validation?.ok === false) {
    blocking.push({ kind: "baseline-invalid", detail: record.baseline.validation.issues.join(",") })
  }
  const caveats = []
  for (const level of record.levels) {
    if (NON_BLOCKING_OUTCOMES.has(level.outcome) && level.outcome !== OUTCOMES.notRequested) {
      caveats.push(`${level.id}: ${reportedStatus(level.outcome)}`
        + `${level.reason ? ` — ${level.reason}` : ""}`)
    }
  }
  if (record.vacuousFiles > 0) {
    caveats.push(`${record.vacuousFiles} file(s) exited 0 without asserting anything`)
  }
  // A timeout is never a pass and never a known-red. It is "we did not find
  // out", and it stays visible until somebody decides which it was. A timeout
  // that ALSO appeared at baseline-cut time is a caveat; a new one blocks above.
  if ((record.timeouts ?? []).length > 0) {
    caveats.push(`${record.timeouts.length} file(s) timed out — neither pass nor `
      + "known failure; the run did not find out")
  }
  if ((record.notExecuted ?? []).length > 0) {
    caveats.push(`${record.notExecuted.length} file(s) are classified as wired but `
      + "no runner executed them")
  }
  if ((record.knownFailures ?? []).length > 0) {
    caveats.push(`${record.knownFailures.length} known-red file(s) carried by the baseline`)
  }
  return { verdict: blocking.length === 0 ? "GO" : "NO-GO", blocking, caveats }
}

// The single most useful line in the whole report: not "npm test failed" but
// which file, which assertion, and what it said.
export function firstDefect(record) {
  const newFailure = (record.newFailures ?? [])[0]
  if (newFailure) {
    return {
      kind: "new-failure",
      file: newFailure.file,
      assertion: newFailure.title,
      detail: newFailure.detail ?? null,
      why: "this failure is not in the baseline, so it appeared since the baseline was cut",
    }
  }
  const failedLevel = record.levels.find((level) => level.outcome === OUTCOMES.fail
    || level.outcome === OUTCOMES.regression)
  if (failedLevel?.firstDefect) return failedLevel.firstDefect
  if (failedLevel) {
    return {
      kind: "level-failed", file: null, assertion: failedLevel.reason ?? failedLevel.id,
      why: `level ${failedLevel.id} reported failure`,
    }
  }
  return null
}

export function writeReport(record, { outDir }) {
  mkdirSync(outDir, { recursive: true })
  const decision = decideVerdict(record)
  const defect = firstDefect(record)
  const full = { ...record, decision, firstDefect: defect }
  const jsonPath = path.join(outDir, "super-regression.json")
  const markdownPath = path.join(outDir, "super-regression.md")
  const htmlPath = path.join(outDir, "super-regression.html")
  writeFileSync(jsonPath, JSON.stringify(full, null, 2))
  const markdown = renderMarkdown(full)
  writeFileSync(markdownPath, markdown)
  writeFileSync(htmlPath, renderHtml(full, markdown))
  return { full, jsonPath, markdownPath, htmlPath }
}

const n = (value) => (value === null || value === undefined ? "N/A" : String(value))

export function renderMarkdown(r) {
  const lines = []
  lines.push(`# Codevalanche Super Regression — ${r.decision.verdict}`)
  lines.push("")
  lines.push(`**${r.decision.verdict}** · mode \`${r.mode}\` · commit \`${n(r.gitHead).slice(0, 9)}\``
    + ` · ${new Date(r.generatedAt).toISOString()} · ${(r.durationMs / 1000).toFixed(1)}s`)
  lines.push("")
  if (r.decision.verdict === "NO-GO") {
    lines.push("## Why this is NO-GO")
    lines.push("")
    for (const item of r.decision.blocking.slice(0, 20)) {
      lines.push(`- **${item.kind}** — ${item.level ?? item.file ?? ""} ${item.detail ?? ""}`.trimEnd())
    }
    lines.push("")
  }
  if (r.firstDefect) {
    lines.push("## First defect")
    lines.push("")
    lines.push(`- **File:** \`${n(r.firstDefect.file)}\``)
    lines.push(`- **Assertion:** ${n(r.firstDefect.assertion)}`)
    lines.push(`- **Why it counts:** ${n(r.firstDefect.why)}`)
    if (r.firstDefect.detail) {
      lines.push("")
      lines.push("```")
      lines.push(String(r.firstDefect.detail).split("\n").slice(0, 14).join("\n"))
      lines.push("```")
    }
    lines.push("")
  }
  if (r.decision.caveats.length > 0) {
    lines.push("## Caveats carried by this GO/NO-GO")
    lines.push("")
    for (const caveat of r.decision.caveats) lines.push(`- ${caveat}`)
    lines.push("")
  }

  lines.push("## Levels")
  lines.push("")
  lines.push("| Level | Outcome | Files | Passed | Failed | Vacuous | Tests | Duration |")
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|")
  for (const level of r.levels) {
    const s = level.summary ?? {}
    lines.push(`| ${level.id} | ${reportedStatus(level.outcome)} | ${n(s.files)} | ${n(s.filesPassed)} `
      + `| ${n(s.filesFailed)} | ${n(s.vacuousFiles)} | ${n(s.tests)} `
      + `| ${level.durationMs ? (level.durationMs / 1000).toFixed(1) + "s" : "—"} |`)
  }
  lines.push("")

  if (r.manifest) {
    lines.push("## Test manifest")
    lines.push("")
    lines.push(`- Test files in repository: **${r.manifest.totals.testFiles}**`)
    lines.push(`- Classified: **${r.manifest.totals.classified}** (unclassified is impossible — the manifest refuses to build)`)
    lines.push(`- Dark before this system: **${r.manifest.totals.darkBefore}**`)
    lines.push(`- Rescued from dark: **${r.manifest.totals.rescuedFromDark}**`)
    lines.push("")
  }

  if (r.parity) {
    lines.push("## Native CLI baselines — Claude and Codex")
    lines.push("")
    lines.push("| Provider | Outcome | total ms | first byte | first token | api ms | non-model ms | in tok | out tok | cost |")
    lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|")
    for (const [provider, phase] of Object.entries(r.parity.phases ?? {})) {
      if (phase.blocked) {
        lines.push(`| ${provider} | ${phase.outcome} | — | — | — | — | — | — | — | ${phase.blocked.reason.slice(0, 40)} |`)
        continue
      }
      for (const record of phase.records ?? []) {
        const t = record.summary.timings ?? {}
        const u = record.summary.usage ?? {}
        lines.push(`| ${provider} | ${record.grade.pass ? "pass" : "fail"} | ${n(t.totalMs)} `
          + `| ${n(t.firstStdoutByteMs)} | ${n(t.firstTokenMs ?? t.firstAgentMessageMs)} `
          + `| ${n(t.cliReportedApiMs)} | ${n(t.nonModelMs)} | ${n(u.input_tokens)} `
          + `| ${n(u.output_tokens)} | ${n(record.summary.costUsd)} |`)
      }
    }
    lines.push("")
    lines.push("`N/A` means the tool did not report the number. Nothing here is estimated.")
    lines.push("")
  }

  if ((r.timeouts ?? []).length > 0) {
    lines.push("## Timed out — no answer either way")
    lines.push("")
    lines.push("These files were killed before they finished. A timeout is not a pass and "
      + "is deliberately kept out of the known-red baseline, because baselining it would "
      + "turn \"we never found out\" into \"we know about that one\". Either the machine "
      + "was loaded, or the file genuinely hangs.")
    lines.push("")
    for (const timeout of r.timeouts) lines.push(`- \`${timeout.file}\``)
    lines.push("")
  }

  if ((r.knownFailures ?? []).length > 0) {
    lines.push("## Known-red, carried by the baseline")
    lines.push("")
    lines.push(`${r.knownFailures.length} file(s) were already failing when the baseline was cut. `
      + "They do not block, and they are not hidden.")
    lines.push("")
    for (const known of r.knownFailures.slice(0, 30)) {
      lines.push(`- \`${known.file}\` — ${known.title ?? "(no assertion recorded)"}`)
    }
    if (r.knownFailures.length > 30) lines.push(`- …and ${r.knownFailures.length - 30} more`)
    lines.push("")
  }

  if (r.artifacts?.length) {
    lines.push("## Artifacts")
    lines.push("")
    for (const artifact of r.artifacts) lines.push(`- \`${artifact}\``)
    lines.push("")
  }
  return lines.join("\n")
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/gu, (char) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]
  ))
}

// Deliberately a single self-contained file with no external assets: the report
// has to survive being emailed, attached to a ticket, or opened from a CI
// artifact zip on a machine with no network.
export function renderHtml(r, markdown) {
  const verdictColor = r.decision.verdict === "GO" ? "#137333" : "#b3261e"
  const rows = markdown
    .split("\n")
    .map((line) => {
      if (line.startsWith("# ")) return `<h1>${escapeHtml(line.slice(2))}</h1>`
      if (line.startsWith("## ")) return `<h2>${escapeHtml(line.slice(3))}</h2>`
      if (line.startsWith("|")) return null
      if (line.startsWith("- ")) return `<li>${escapeHtml(line.slice(2))}</li>`
      if (line.trim() === "") return ""
      return `<p>${escapeHtml(line)}</p>`
    })
    .filter((line) => line !== null)
    .join("\n")
  const tableHtml = renderTables(markdown)
  return `<!doctype html>
<meta charset="utf-8">
<title>Codevalanche Super Regression — ${escapeHtml(r.decision.verdict)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
         margin: 0 auto; max-width: 62rem; padding: 2rem 1.25rem; }
  h1 { font-size: 1.6rem; }
  .verdict { display:inline-block; padding:.35rem .9rem; border-radius:.4rem; color:#fff;
             background:${verdictColor}; font-weight:600; letter-spacing:.02em; }
  table { border-collapse: collapse; width: 100%; margin: .75rem 0 1.5rem; font-size: .92rem;
          display:block; overflow-x:auto; }
  th, td { border: 1px solid rgba(128,128,128,.35); padding: .4rem .6rem; text-align: left; }
  th { background: rgba(128,128,128,.12); }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .88em; }
  li { margin: .15rem 0; }
</style>
<h1>Codevalanche Super Regression</h1>
<p><span class="verdict">${escapeHtml(r.decision.verdict)}</span>
   &nbsp; mode <code>${escapeHtml(r.mode)}</code>
   &nbsp; commit <code>${escapeHtml(String(r.gitHead).slice(0, 9))}</code>
   &nbsp; ${escapeHtml(new Date(r.generatedAt).toISOString())}</p>
${tableHtml}
<hr>
<details><summary>Full report text</summary>
${rows}
</details>
`
}

function renderTables(markdown) {
  const out = []
  const lines = markdown.split("\n")
  let heading = null
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].startsWith("## ")) heading = lines[i].slice(3)
    if (!lines[i].startsWith("|")) continue
    const block = []
    while (i < lines.length && lines[i].startsWith("|")) { block.push(lines[i]); i += 1 }
    if (block.length < 2) continue
    const cells = (line) => line.split("|").slice(1, -1).map((cell) => cell.trim())
    const head = cells(block[0])
    const body = block.slice(2).map(cells)
    out.push(`<h2>${escapeHtml(heading ?? "")}</h2><table><thead><tr>`
      + head.map((cell) => `<th>${escapeHtml(cell)}</th>`).join("")
      + "</tr></thead><tbody>"
      + body.map((row) => "<tr>" + row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("") + "</tr>").join("")
      + "</tbody></table>")
  }
  return out.join("\n")
}
