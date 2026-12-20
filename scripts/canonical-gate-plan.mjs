/** Select the existing phase descriptors with their explicit prerequisites. */
export function buildCanonicalPhasePlan(phases, only = "") {
  const byId = new Map()
  for (const phase of phases) {
    if (!phase.id || byId.has(phase.id)) throw new Error(`duplicate or absent canonical phase: ${phase.id}`)
    byId.set(phase.id, phase)
  }
  const selected = phases.filter((phase) => !only || (only === "tests" ? phase.kind === "tap" : phase.id === only))
  if (selected.length === 0) throw new Error(`no phase matches --only=${only}`)
  const done = new Set(), visiting = new Set(), ordered = []
  function visit(phase) {
    if (done.has(phase.id)) return
    if (visiting.has(phase.id)) throw new Error(`cyclic canonical prerequisite: ${phase.id}`)
    visiting.add(phase.id)
    if (phase.requires !== undefined && (!Array.isArray(phase.requires) || phase.requires.some((id) => typeof id !== "string"))) {
      throw new Error(`invalid canonical prerequisites: ${phase.id}`)
    }
    for (const id of phase.requires ?? []) {
      const prerequisite = byId.get(id)
      if (!prerequisite) throw new Error(`unknown canonical prerequisite ${id} required by ${phase.id}`)
      visit(prerequisite)
    }
    visiting.delete(phase.id)
    done.add(phase.id)
    ordered.push(phase)
  }
  for (const phase of selected) visit(phase)
  return ordered
}

export function canonicalPhaseBlockReason(phase, results, scripts) {
  for (const id of phase.requires ?? []) {
    if (results.find((result) => result.id === id)?.status !== "PASS") return `blocked: prerequisite ${id} did not PASS`
  }
  // --ignore-scripts suppresses both sides of npm's lifecycle. Never silently
  // discard a future post hook that the descriptor does not account for.
  if (phase.lifecycleInPlan && scripts[`post${phase.script}`]) return `blocked: post${phase.script} lifecycle is not represented in the canonical plan`
  return null
}

export function canonicalNpmArguments(phase) {
  if (phase.lifecycleInPlan) {
    if (!(phase.requires ?? []).includes(`pre${phase.script}`)) throw new Error(`unrepresented npm prerequisite for ${phase.id}`)
    return ["--ignore-scripts", "run", phase.script]
  }
  return ["run", phase.script]
}
