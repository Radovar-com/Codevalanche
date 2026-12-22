// A public version is built only from source the public repository already has.
// There is no override: publish the source first, then the version.
export const PUBLIC_SOURCE_REPO = "Radovar-com/Codevalanche"
const BRANCH = "main"

/** The two reads the gate needs, as `gh` arguments. */
export function publicSourceCalls(commit) {
  return {
    ancestry: ["api", `repos/${PUBLIC_SOURCE_REPO}/compare/${commit}...${BRANCH}`, "--jq", ".status"],
    version: ["api", `repos/${PUBLIC_SOURCE_REPO}/contents/package.json?ref=${commit}`, "-H", "Accept: application/vnd.github.raw+json"],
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
    return found === version ? null : `public_source_version_mismatch: the public source at ${commit} is ${found}, not ${version}`
  } catch (error) {
    return `public_source_unreadable: ${String(error?.message || error).split(/\r?\n/u)[0]}`
  }
}
