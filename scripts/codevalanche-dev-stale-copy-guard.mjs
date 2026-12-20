import { execFileSync } from "node:child_process"

// THE OLD-COPY GUARD (owner, 17 Oct 2026).
//
// The repository has many checkouts side by side (one per agent lane). A dev
// server started from a lane that main has moved past serves yesterday's app:
// the owner opened localhost:3000 from a lane 54 commits behind main and saw
// fixes "come back" that main had shipped hours earlier.
//
// So `npm run dev` refuses a checkout whose HEAD does not contain the local
// `main`: a lane on top of main (its own work, not yet merged) still runs.
// Browser-test servers (they run the commit under test on purpose) and CI are
// exempt, and CODEVALANCHE_DEV_ALLOW_OLD_COPY=1 opts in knowingly. Anything the
// guard cannot read (no git, no local main) lets the server start.

export const CODEVALANCHE_DEV_ALLOW_OLD_COPY_ENV = "CODEVALANCHE_DEV_ALLOW_OLD_COPY"

/** Pure verdict, from what git answered. */
export function judgeCodevalancheDevCheckout(input) {
  const env = input.env ?? {}
  if (env[CODEVALANCHE_DEV_ALLOW_OLD_COPY_ENV] === "1") return { ok: true, reason: "opted_in" }
  if (env.CI || env.CODEVALANCHE_E2E_PROFILE_ISOLATION) return { ok: true, reason: "test_server" }
  if (!input.head || !input.main) return { ok: true, reason: "unknown" }
  if (input.head === input.main || input.containsMain === true) return { ok: true, reason: "current" }
  return { ok: false, reason: "behind_main", behindBy: input.behindBy ?? null }
}

function git(repoRoot, args) {
  return execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim()
}

/** Reads git and judges. Never throws. */
export function checkCodevalancheDevCheckout(repoRoot, env = process.env) {
  let head = null, main = null, containsMain = false, behindBy = null
  try {
    head = git(repoRoot, ["rev-parse", "HEAD"])
    main = git(repoRoot, ["rev-parse", "--verify", "--quiet", "refs/heads/main"])
    try { git(repoRoot, ["merge-base", "--is-ancestor", main, head]); containsMain = true } catch { containsMain = false }
    if (!containsMain) behindBy = Number(git(repoRoot, ["rev-list", "--count", `${head}..${main}`])) || null
  } catch {
    // No git or no local main: nothing to compare against.
  }
  return { ...judgeCodevalancheDevCheckout({ env, head, main, containsMain, behindBy }), repoRoot }
}
