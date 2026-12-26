// An installer is built only from a commit whose discipline gate passed, on that exact commit.
// The gate writes the receipt: npm run disciplina -- --baza <commit the change starts from>
// There is no override: a build that must skip it is a rehearsal or a dirty local build, and neither can be published.
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const COMMIT = /^[0-9a-f]{40}$/u

/** Why this receipt does not vouch for this commit, or null. `steps` are the ids the gate has today. */
export function disciplineReceiptProblem({ receipt, commit, steps }) {
  if (!COMMIT.test(String(commit))) return "discipline_commit_invalid"
  if (!receipt || receipt.schema !== "codevalanche.disciplina-chitanta@1") return "discipline_receipt_invalid"
  if (receipt.commit !== commit) return `discipline_receipt_other_commit: ${receipt.commit}`
  if (receipt.arboreCurat !== true) return "discipline_receipt_dirty_tree"
  if (typeof receipt.comparatCu !== "string" || /^0*$/u.test(receipt.comparatCu)) return "discipline_receipt_without_base"
  const rows = Array.isArray(receipt.pasi) ? receipt.pasi : []
  const red = rows.filter((row) => row.iesire !== 0).map((row) => row.id)
  if (receipt.ok !== true || red.length) return `discipline_gate_red: ${red.join(", ")}`
  const missing = steps.filter((id) => !rows.some((row) => row.id === id))
  return missing.length ? `discipline_steps_missing: ${missing.join(", ")}` : null
}

export async function assertDisciplineReceipt({ repoRoot, commit }) {
  const file = path.join(repoRoot, "test-results", "disciplina", `disciplina-${String(commit).slice(0, 12)}.json`)
  const how = "run: npm run disciplina -- --baza <commit the change starts from>"
  if (!existsSync(file)) throw new Error(`discipline_receipt_missing: ${file}; ${how}`)
  const { pasi } = await import(pathToFileURL(path.join(repoRoot, "scripts/disciplina/poarta.mjs")).href)
  const receipt = JSON.parse(readFileSync(file, "utf8"))
  let problem = disciplineReceiptProblem({ receipt, commit, steps: pasi(() => true).map((step) => step.id) })
  if (!problem) {
    // A commit compared with itself hides every raised ceiling.
    const base = spawnSync("git", ["rev-parse", "--verify", "--end-of-options", `${receipt.comparatCu}^{commit}`], { cwd: repoRoot, encoding: "utf8", windowsHide: true })
    if (base.status !== 0 || base.stdout.trim() === commit) problem = "discipline_receipt_base_is_not_an_earlier_commit"
  }
  if (problem) throw new Error(`${problem}; ${how}`)
}
