// A public version is built only from source the public repository already has.
// There is no override: publish the source first, then the version.
export const PUBLIC_SOURCE_REPO = "Radovar-com/Codevalanche"
const BRANCH = "main"

// The job that runs the discipline gate, the typecheck and lint on the commit itself.
const REQUIRED_CHECK = "quality"

/** The reads the gate needs, as `gh` arguments. */
export function publicSourceCalls(commit) {
  return {
    ancestry: ["api", `repos/${PUBLIC_SOURCE_REPO}/compare/${commit}...${BRANCH}`, "--jq", ".status"],
    version: ["api", `repos/${PUBLIC_SOURCE_REPO}/contents/package.json?ref=${commit}`, "-H", "Accept: application/vnd.github.raw+json"],
    check: ["api", `repos/${PUBLIC_SOURCE_REPO}/commits/${commit}/check-runs?check_name=${REQUIRED_CHECK}&filter=latest`, "--jq",
      '[.check_runs[] | select(.app.slug == "github-actions") | .conclusion // .status] | join(" ")'],
  }
}

/** `read` runs one gh call and returns its output; a read that fails is a refusal, not a pass. */
export function publicSourceProblem({ version, commit, read }) {
  if (!/^[0-9a-f]{40}$/u.test(String(commit))) return "public_source_commit_invalid"
  const calls = publicSourceCalls(commit)
  try {
    const status = read(calls.ancestry).trim()
    if (status !== "ahead" && status !== "identical") return `public_source_missing: ${commit} is not on ${PUBLIC_SOURCE_REPO} ${BRANCH}`
    const found = JSON.parse(read(calls.version)).version
    if (found !== version) return `public_source_version_mismatch: the public source at ${commit} is ${found}, not ${version}`
    const results = read(calls.check).trim().split(/\s+/u).filter(Boolean)
    return results.length && results.every(result => result === "success") ? null
      : `public_source_check_not_green: ${REQUIRED_CHECK} at ${commit} is ${results.join(", ") || "missing"}`
  } catch (error) {
    return `public_source_unreadable: ${String(error?.message || error).split(/\r?\n/u)[0]}`
  }
}
