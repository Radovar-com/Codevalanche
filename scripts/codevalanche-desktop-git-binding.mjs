import { spawnSync } from "node:child_process"
import { realpathSync } from "node:fs"
import path from "node:path"

/** Git worktrees use a .git file. Monorepo packages use their tracked package.json
 * as the namespace anchor; an ignored/untracked archive cannot borrow parent HEAD.
 */
export function assertCodevalancheDesktopGitSourceRoot(root, env, inputDeps = {}) {
  const spawn = inputDeps.spawnSync ?? spawnSync
  const physical = value => { try { return realpathSync(value) } catch { return path.resolve(value) } }
  const sourceRoot = physical(root)
  const options = { cwd: root, env, encoding: "utf8", windowsHide: true }
  const top = spawn("git", ["rev-parse", "--show-toplevel"], options)
  const text = String(top?.stdout || "").trim()
  if (top?.status !== 0 || !path.isAbsolute(text)) throw new Error("source_git_root_unavailable")
  const gitRoot = physical(text)
  const relative = path.relative(gitRoot, sourceRoot)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("source_git_root_unrelated")
  if (relative) {
    const anchor = spawn("git", ["ls-files", "--error-unmatch", "--", "package.json"], options)
    if (anchor?.status !== 0 || String(anchor.stdout || "").trim() !== "package.json") throw new Error("source_git_root_unrelated_archive")
  }
  return { gitRoot, sourcePrefix: relative.split(path.sep).join("/") }
}

export function assertCodevalancheDesktopCleanGitBinding(root, env, inputDeps = {}) {
  if (!env || typeof env !== "object") {
    throw new Error("[tauri-build] git_binding_env_required")
  }
  const deps = { spawnSync, ...inputDeps }
  const options = {
    cwd: root,
    encoding: "utf8",
    env,
    windowsHide: true,
  }
  // Runtime workspaces are tracked gitlinks in this historical repository and
  // are expected to have dirty nested worktrees while the owner uses the app.
  // Their bytes are excluded from the Tauri payload. Ignore only nested dirt;
  // a changed/staged gitlink pointer or any source edit still appears and fails.
  // `git status` can report a tracked file as modified when a generator merely
  // refreshed its stat metadata while leaving the normalized blob byte-identical
  // to HEAD (Next does this to next-env.d.ts). Bind release cleanliness to
  // content, staging and untracked paths separately so a timestamp cannot block
  // a release and no real change can hide behind that exception.
  const unstaged = deps.spawnSync(
    "git",
    ["diff", "--quiet", "--ignore-submodules=dirty", "--"],
    options,
  )
  const staged = deps.spawnSync(
    "git",
    ["diff", "--cached", "--quiet", "--ignore-submodules=dirty", "--"],
    options,
  )
  const untracked = deps.spawnSync(
    "git",
    ["ls-files", "--others", "--exclude-standard", "-z"],
    options,
  )
  if (
    ![0, 1].includes(unstaged.status)
    || ![0, 1].includes(staged.status)
    || untracked.status !== 0
  ) throw new Error("[tauri-build] git_status_failed")
  const dirty = unstaged.status === 1
    || staged.status === 1
    || String(untracked.stdout || "").length > 0
  if (dirty && env.CODEVALANCHE_DESKTOP_ALLOW_DIRTY_LOCAL_BUILD !== "1") {
    throw new Error("[tauri-build] dirty_worktree_forbidden")
  }
  assertCodevalancheDesktopGitSourceRoot(root, env, deps)
  const result = deps.spawnSync("git", ["rev-parse", "HEAD"], options)
  const head = String(result.stdout || "").trim()
  if (result.status !== 0 || !/^[a-f0-9]{40}$/u.test(head)) {
    throw new Error("[tauri-build] exact_git_head_unavailable")
  }
  // A caller that needs the full history (complete count) asks for it. Since the
  // owner's 20 Oct 2026 numbering the build's version comes from package.json,
  // so no build step derives a version from the count any more.
  if (inputDeps.requireCompleteHistory) {
    const history = deps.spawnSync("git", ["rev-parse", "--is-shallow-repository"], options)
    if (!history || history.status !== 0 || String(history.stdout || "").trim() !== "false") {
      throw new Error("[tauri-build] complete_git_history_required_for_implicit_dev_version")
    }
  }
  // The count is advisory; a caller requiring complete history also requires a
  // positive count.
  const counted = deps.spawnSync("git", ["rev-list", "--count", "HEAD"], options)
  const countText = String((counted && counted.stdout) || "").trim()
  const commitCount = counted && counted.status === 0 && /^\d+$/u.test(countText) ? Number.parseInt(countText, 10) : null
  if (inputDeps.requireCompleteHistory && (!Number.isSafeInteger(commitCount) || commitCount < 1)) {
    throw new Error("[tauri-build] dev_version_commit_count_required")
  }
  return { head, commitCount }
}
