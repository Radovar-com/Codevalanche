/**
 * Wave 12.1 — fixture snapshot/restore helper for the WYSIWYG smoke
 * suite.
 *
 * The autosave smoke test (codevalanche-workspace-spec-wysiwyg-smoke.spec.ts)
 * types a probe paragraph into the seeded `spec-mobile-foundations`
 * page and waits for the autosave hook to flip the save-status pill to
 * "saved". That action writes the probe through to the local workspace
 * filesystem under `.creator-workspaces/local-dev/<workspaceId>/docs/specs/`:
 *
 *   - `spec-mobile-foundations.document.json`  (Tiptap snapshot sidecar
 *                                                — autosave writes this
 *                                                on every successful
 *                                                tick)
 *   - `spec-mobile-foundations.draft.json`     (draft body + metadata —
 *                                                also rewritten by the
 *                                                save action)
 *
 * The page reads the .document.json sidecar on next load, so the probe
 * survives a reload — which is exactly what the test asserts. But
 * without cleanup, every run accumulates a new probe paragraph in the
 * fixture and the local file drifts unboundedly.
 *
 * This helper:
 *   1. Snapshots all `spec-mobile-foundations.*` files into memory
 *      before the test session,
 *   2. Restores them byte-for-byte after the session (or on early
 *      failure), so repeated runs do NOT mutate the local fixture
 *      cumulatively.
 *
 * `.creator-workspaces/` is already gitignored, so the pollution
 * never reaches a commit. This helper exists for local-developer
 * sanity: running the smoke twice in a row should leave the workspace
 * identical to its pre-Wave-12 state.
 *
 * Also handles next-env.d.ts: Next.js dev server rewrites the import
 * path from `.next/types/routes.d.ts` (the committed production form)
 * to `.next/dev/types/routes.d.ts` (dev form) on every startup. We
 * restore the committed form after the test session so the working
 * tree stays clean.
 */

import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const REPO_ROOT = path.resolve(process.cwd())
const WORKSPACES_ROOT = path.join(REPO_ROOT, ".creator-workspaces", "local-dev")
const SPEC_SLUG = "spec-mobile-foundations"
const NEXT_ENV_PATH = path.join(REPO_ROOT, "next-env.d.ts")

/**
 * Restore a tracked file to its committed-in-HEAD form via `git
 * checkout --`. This lets git own the line-ending policy
 * (`text=auto` in .gitattributes normalises LF<->CRLF) so we don't
 * leave a phantom diff on Windows when the test machine writes the
 * bytes back.
 *
 * Used for next-env.d.ts: Next.js dev rewrites the import path on
 * startup. Calling `git checkout -- next-env.d.ts` after the dev
 * server stops puts the file back in the canonical committed shape
 * regardless of prior runs.
 *
 * Returns true when git restored the file, false when git was
 * unavailable / the file is untracked / the command failed (in those
 * cases the caller falls back to a byte-level restore).
 */
function tryGitCheckout(filePath: string): boolean {
  try {
    const relPath = path
      .relative(REPO_ROOT, filePath)
      .split(path.sep)
      .join("/")
    execFileSync("git", ["checkout", "--", relPath], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "ignore", "ignore"],
    })
    return true
  } catch {
    return false
  }
}

/**
 * Probe whether a path is tracked in git's HEAD. Used to decide
 * whether `git checkout --` is the right restore tool for a given
 * file, or whether we should fall back to a byte-level snapshot
 * (untracked / gitignored paths must use the byte snapshot).
 */
function isTrackedInGit(filePath: string): boolean {
  try {
    const relPath = path
      .relative(REPO_ROOT, filePath)
      .split(path.sep)
      .join("/")
    execFileSync("git", ["cat-file", "-e", `HEAD:${relPath}`], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "ignore", "ignore"],
    })
    return true
  } catch {
    return false
  }
}

interface FileSnapshot {
  path: string
  // `null` means the file did not exist when the snapshot was taken;
  // restore should delete it again if it has appeared since.
  bytes: Buffer | null
}

interface SessionSnapshot {
  specFixtures: FileSnapshot[]
  nextEnv: FileSnapshot
}

let activeSnapshot: SessionSnapshot | null = null

function findSpecDocsDirs(): string[] {
  if (!fs.existsSync(WORKSPACES_ROOT)) return []
  const entries = fs.readdirSync(WORKSPACES_ROOT, { withFileTypes: true })
  const dirs: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = path.join(WORKSPACES_ROOT, entry.name, "docs", "specs")
    if (fs.existsSync(candidate)) {
      dirs.push(candidate)
    }
  }
  return dirs
}

function listSpecFixtureFiles(): string[] {
  const out: string[] = []
  for (const docsDir of findSpecDocsDirs()) {
    const files = fs.readdirSync(docsDir)
    for (const name of files) {
      if (name === `${SPEC_SLUG}.md`) {
        out.push(path.join(docsDir, name))
        continue
      }
      // All sidecars share the `<slug>.<facet>.<ext>` shape.
      if (name.startsWith(`${SPEC_SLUG}.`)) {
        out.push(path.join(docsDir, name))
      }
    }
  }
  return out
}

function readSnapshot(filePath: string): FileSnapshot {
  if (!fs.existsSync(filePath)) {
    return { path: filePath, bytes: null }
  }
  return { path: filePath, bytes: fs.readFileSync(filePath) }
}

function restoreSnapshot(snapshot: FileSnapshot): void {
  if (snapshot.bytes === null) {
    if (fs.existsSync(snapshot.path)) {
      fs.rmSync(snapshot.path)
    }
    return
  }
  // Defensive: only rewrite when bytes drifted, so we don't bump mtimes
  // on green runs that never touched the file.
  const current = fs.existsSync(snapshot.path)
    ? fs.readFileSync(snapshot.path)
    : null
  if (current !== null && current.equals(snapshot.bytes)) return
  fs.mkdirSync(path.dirname(snapshot.path), { recursive: true })
  fs.writeFileSync(snapshot.path, snapshot.bytes)
}

export function snapshotWysiwygFixtures(): void {
  const specFixtures = listSpecFixtureFiles().map(readSnapshot)
  // The .creator-workspaces tree is gitignored, so byte-level snapshot
  // is the only option for the spec sidecars. For next-env.d.ts the
  // on-disk version is unreliable (Next.js dev rewrites the import
  // path on startup), so we record the file's path here and let
  // restoreWysiwygFixtures defer to `git checkout --` which handles
  // line-ending normalisation correctly.
  const nextEnv: FileSnapshot = isTrackedInGit(NEXT_ENV_PATH)
    ? // sentinel: bytes=null + path present means "let git restore it"
      { path: NEXT_ENV_PATH, bytes: null }
    : readSnapshot(NEXT_ENV_PATH)
  activeSnapshot = { specFixtures, nextEnv }
}

export function restoreWysiwygFixtures(): void {
  const snapshot = activeSnapshot
  if (!snapshot) return
  for (const fileSnapshot of snapshot.specFixtures) {
    restoreSnapshot(fileSnapshot)
  }
  if (
    snapshot.nextEnv.path === NEXT_ENV_PATH &&
    snapshot.nextEnv.bytes === null &&
    isTrackedInGit(NEXT_ENV_PATH)
  ) {
    // Use git to handle line-ending normalisation. If git is
    // unavailable for any reason we fall through to the byte-level
    // restore (which deletes the file when bytes === null — wrong
    // for a tracked file, so check before).
    if (!tryGitCheckout(NEXT_ENV_PATH)) {
      // Best-effort fallback: re-snapshot from disk and write it back.
      // The session loses the canonical-state guarantee but the file
      // stays present at whatever Next.js last wrote.
      restoreSnapshot(readSnapshot(NEXT_ENV_PATH))
    }
  } else {
    restoreSnapshot(snapshot.nextEnv)
  }
  activeSnapshot = null
}
