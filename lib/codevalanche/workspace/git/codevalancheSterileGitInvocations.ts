import { findGitSubcommand, parseCodevalancheSterileGitCommand } from "./codevalancheSterileGitConfig.ts"

/** Existing Git invocation shapes and flags, shared by the runner without widening its door. */
const ALLOWED_GIT_SUBCOMMANDS = new Set([
  "add",
  "apply",
  "branch",
  "clone",
  "check-ref-format",
  "commit",
  "config",
  "diff",
  "fetch",
  "for-each-ref",
  "init",
  "ls-files",
  "log",
  "ls-remote",
  "pull",
  "push",
  "remote",
  "read-tree",
  "reset",
  "rev-list",
  "rev-parse",
  "show",
  "status",
  "switch",
  "symbolic-ref",
  "worktree",
])

/**
 * `worktree` is the only allow-listed subcommand whose NESTED subcommands
 * mutate: `add`, `remove`, `prune`, `move`, `lock`, `unlock` and `repair` all
 * change repository state, and `add` additionally materializes a whole working
 * tree. Only `list` is admitted, and it is admitted by exact shape rather than
 * by "not one of the bad ones", so a nested subcommand Git adds tomorrow is
 * refused by default instead of inherited silently.
 */
const ALLOWED_WORKTREE_SUBCOMMANDS = new Set(["list", "add", "remove"])

const ALLOWED_WORKTREE_LIST_OPTIONS = new Set(["--porcelain", "-z"])

/**
 * `for-each-ref` is read-only, but "read-only" is not the whole question: the
 * ref pattern decides WHICH refs it discloses, and Codevalanche keeps its checkpoint
 * lineage under `refs/codevalanche/*`. An unrestricted pattern would let a caller
 * enumerate that namespace through a door opened for a branch picker. So the
 * pattern set is pinned, and so is the format vocabulary — `--format` is a small
 * expression language (`%(if)`, `%(contents)`, `%(align)`) and letting it
 * through unchecked hands the caller a reader it was never audited for.
 */
const ALLOWED_FOR_EACH_REF_PATTERNS = new Set([
  "refs/heads",
  "refs/heads/*",
  "refs/remotes",
  "refs/remotes/*",
  "refs/tags",
  "refs/tags/*",
])

const ALLOWED_FOR_EACH_REF_ATOMS = new Set([
  "refname",
  "refname:short",
  "objectname",
  "objecttype",
  "upstream:short",
  "HEAD",
  "committerdate:iso-strict",
  "subject",
])

/**
 * TAB only. `%0a` and `%00` would inject the record separator the ref parser
 * splits on, so a single crafted subject could forge extra ref records — the
 * framing is part of the parser's correctness argument, not decoration.
 */
const ALLOWED_FOR_EACH_REF_ESCAPES = new Set(["09"])

export function addSubcommandSafetyFlags(args: string[]): string[] {
  const next = [...args]
  const command = findGitSubcommand(next)
  if (!command) return next

  // Command-line flags override remote.<name>.uploadpack/receivepack; config
  // overrides do not reliably neutralize those repository-chosen programs.
  if (command.name === "fetch" || command.name === "pull") {
    next.splice(command.index + 1, 0, "--upload-pack=git-upload-pack")
  } else if (command.name === "push") {
    next.splice(command.index + 1, 0, "--receive-pack=git-receive-pack")
  }

  if (["diff", "log", "show", "whatchanged"].includes(command.name)) {
    const flags = ["--no-ext-diff", "--no-textconv"]
      .filter((flag) => !next.includes(flag))
    next.splice(command.index + 1, 0, ...flags)
  }
  if (command.name === "commit") {
    const flags = [
      ...(next.includes("--no-verify") ? [] : ["--no-verify"]),
      ...(next.includes("--no-gpg-sign") ? [] : ["--no-gpg-sign"]),
    ]
    next.splice(command.index + 1, 0, ...flags)
  }
  return next
}

export function isMaterializingGitCommand(args: string[]) {
  const command = findGitSubcommand(args)
  if (!command) return false
  if ([
    "add",
    "apply",
    "commit",
    "checkout",
    "checkout-index",
    "cherry-pick",
    "merge",
    "rebase",
    "restore",
    "revert",
    "status",
    "stash",
    "switch",
    "clone",
    "pull",
  ].includes(command.name)) {
    return true
  }
  if (command.name === "diff") {
    return true
  }
  if (command.name === "reset") {
    return args.includes("--hard")
  }
  if (command.name === "read-tree") {
    return args.includes("-u") || args.includes("--reset")
  }
  // Defense in depth: `worktree add` is already refused outright by
  // assertCodevalancheGitWorktreeInvocationAllowed, so this branch is only reachable
  // if that allow-list is neutered. It stays so the filter gate is not resting
  // on a single check.
  if (command.name === "worktree") {
    return findNestedSubcommand(args, command.index + 1) === "add" && !args.includes("--no-checkout")
  }
  return false
}

function findNestedSubcommand(args: string[], startIndex: number) {
  for (let index = startIndex; index < args.length; index += 1) {
    const value = args[index] || ""
    if (value.startsWith("-")) continue
    return value.toLowerCase()
  }
  return null
}

export function assertCodevalancheSterileGitInvocationAllowed(
  args: string[],
  githubCredentialAuthorityPresent = false,
) {
  const command = parseCodevalancheSterileGitCommand(args)
  if (!ALLOWED_GIT_SUBCOMMANDS.has(command.name)) {
    throw new Error(`codevalanche_git_subcommand_blocked:${command.name}`)
  }

  const commandArgs = args.slice(command.index + 1)
  for (const value of commandArgs) {
    const normalized = value.toLowerCase()
    if (
      normalized === "--ext-diff"
      || normalized === "--textconv"
      || normalized === "--show-signature"
      || normalized.startsWith("--show-signature=")
    ) {
      throw new Error(`codevalanche_git_unsafe_command_option_blocked:${normalized}`)
    }
  }

  if (command.name === "config") assertCodevalancheGitConfigInvocationAllowed(commandArgs)
  if (command.name === "commit" && commandArgs.some(isGitSigningOption)) {
    throw new Error("codevalanche_git_commit_signing_blocked")
  }
  if (command.name === "init" && commandArgs.some((value) => value === "--template" || value.startsWith("--template="))) {
    throw new Error("codevalanche_git_init_template_override_blocked")
  }
  if (command.name === "remote" && (commandArgs.length !== 1 || commandArgs[0] !== "-v")) {
    throw new Error("codevalanche_git_remote_operation_blocked")
  }
  if (command.name === "worktree") assertCodevalancheGitWorktreeInvocationAllowed(commandArgs)
  if (command.name === "for-each-ref") assertCodevalancheGitForEachRefInvocationAllowed(commandArgs)
  if (command.name === "branch") assertCodevalancheGitBranchInvocationAllowed(commandArgs)
  if (command.name === "clone") assertCodevalancheGitCloneInvocationAllowed(commandArgs)
  if (command.name === "check-ref-format") assertCodevalancheGitCheckRefInvocationAllowed(commandArgs)
  if (command.name === "switch") assertCodevalancheGitSwitchInvocationAllowed(commandArgs)
  if (command.name === "push" && !githubCredentialAuthorityPresent) {
    assertCodevalancheGitPushInvocationAllowed(commandArgs)
  }
  if (command.name === "ls-remote" && !githubCredentialAuthorityPresent) {
    throw new Error("codevalanche_git_ls_remote_operation_blocked")
  }
  if (command.name === "pull") assertCodevalancheGitPullInvocationAllowed(commandArgs)
  if (command.name === "fetch") assertCodevalancheGitFetchInvocationAllowed(commandArgs)
  if (command.name === "symbolic-ref") assertCodevalancheGitSymbolicRefInvocationAllowed(commandArgs)
}

function assertCodevalancheGitConfigInvocationAllowed(commandArgs: string[]) {
  const allowed = [
    ["--includes", "--name-only", "--null", "--get-regexp", "^filter\\."],
    ["--local", "--no-includes", "--get", "remote.origin.url"],
    ["--local", "--no-includes", "--get", "extensions.worktreeConfig"],
    ["--local", "--no-includes", "--get-all", "remote.origin.pushurl"],
    ["--local", "--no-includes", "--null", "--list"],
    ["--worktree", "--no-includes", "--null", "--list"],
  ]
  if (!allowed.some((shape) => sameStringArrays(commandArgs, shape))) {
    throw new Error("codevalanche_git_config_operation_blocked")
  }
}

export function sameStringArrays(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function assertCodevalancheGitBranchInvocationAllowed(commandArgs: string[]) {
  if (commandArgs.length === 1) {
    assertCodevalancheGitNamedArgument(commandArgs[0] || "", "branch")
    return
  }
  if (commandArgs.length === 3 && commandArgs[0] === "--delete" && commandArgs[1] === "--force") {
    assertCodevalancheGitNamedArgument(commandArgs[2] || "", "branch")
    return
  }
  throw new Error("codevalanche_git_branch_operation_blocked")
}

/** The only clone shape is GitHub project import; generic clones stay refused. */
function assertCodevalancheGitCloneInvocationAllowed(commandArgs: string[]) {
  let index = 0
  if (commandArgs[index] !== "--depth") throw new Error("codevalanche_git_clone_operation_blocked")
  const depth = commandArgs[index + 1] || ""
  if (!/^[1-9][0-9]{0,3}$/.test(depth) || Number(depth) > 1000) {
    throw new Error("codevalanche_git_clone_depth_invalid")
  }
  index += 2
  if (commandArgs[index] !== "--no-tags" || commandArgs[index + 1] !== "--single-branch") {
    throw new Error("codevalanche_git_clone_operation_blocked")
  }
  index += 2
  if (commandArgs[index] === "--branch") {
    assertCodevalancheGitNamedArgument(commandArgs[index + 1] || "", "branch")
    index += 2
  }
  if (commandArgs[index] !== "--") throw new Error("codevalanche_git_clone_operation_blocked")
  const remote = commandArgs[index + 1] || ""
  const destination = commandArgs[index + 2] || ""
  if (index + 3 !== commandArgs.length) throw new Error("codevalanche_git_clone_operation_blocked")
  if (!/^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}\.git$/.test(remote)) {
    throw new Error("codevalanche_git_clone_remote_blocked")
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(destination)) {
    throw new Error("codevalanche_git_clone_destination_invalid")
  }
}

function assertCodevalancheGitCheckRefInvocationAllowed(commandArgs: string[]) {
  if (commandArgs.length !== 2 || commandArgs[0] !== "--branch") {
    throw new Error("codevalanche_git_check_ref_operation_blocked")
  }
  assertCodevalancheGitNamedArgument(commandArgs[1] || "", "branch")
}

function assertCodevalancheGitSwitchInvocationAllowed(commandArgs: string[]) {
  const branch = commandArgs.length === 1
    ? commandArgs[0]
    : commandArgs.length === 2 && commandArgs[0] === "-c"
      ? commandArgs[1]
      : null
  if (!branch) throw new Error("codevalanche_git_switch_operation_blocked")
  assertCodevalancheGitNamedArgument(branch, "branch")
}

/**
 * `push --porcelain [--set-upstream] [--force-with-lease=refs/heads/<b>:<oid>] <remote> <b>`.
 *
 * THE ONLY FORCE THIS DOOR ADMITS IS A LEASED ONE. A bare `--force`, a
 * `--force-with-lease` with no expected value (which Git resolves to "whatever
 * the tracking ref says", i.e. a force against a stale read), and a lease
 * naming a different branch than the one pushed are all refused by shape
 * before a process exists. The expected value is either a full 40-hex object
 * id (the remote tip the caller last observed) or empty (the branch must not
 * exist remotely yet), which is exactly the vocabulary the GitHub-bound push
 * already uses.
 */
function assertCodevalancheGitPushInvocationAllowed(commandArgs: string[]) {
  if (commandArgs[0] !== "--porcelain") throw new Error("codevalanche_git_push_operation_blocked")
  const values = commandArgs.slice(1)
  if (values[0] === "--delete") {
    if (values.length !== 3) throw new Error("codevalanche_git_push_operation_blocked")
    assertCodevalancheGitNamedArgument(values[1] || "", "remote")
    assertCodevalancheGitNamedArgument(values[2] || "", "branch")
    return
  }
  if (values[0] === "--set-upstream") values.shift()
  let leaseBranch: string | null = null
  if (values[0]?.startsWith("--force-with-lease")) {
    const leaseMatch = (values.shift() || "").match(/^--force-with-lease=refs\/heads\/([^:]+):([a-f0-9]{40})?$/)
    if (!leaseMatch) throw new Error("codevalanche_git_push_lease_shape_blocked")
    leaseBranch = leaseMatch[1] || ""
    assertCodevalancheGitNamedArgument(leaseBranch, "branch")
  }
  if (values.length !== 2) throw new Error("codevalanche_git_push_operation_blocked")
  assertCodevalancheGitNamedArgument(values[0] || "", "remote")
  assertCodevalancheGitNamedArgument(values[1] || "", "branch")
  if (leaseBranch !== null && leaseBranch !== values[1]) {
    throw new Error("codevalanche_git_push_lease_branch_mismatch")
  }
}

/**
 * `fetch <remote>`, and nothing else: no refspec (which could write an
 * arbitrary local ref), no `--prune` (which deletes remote-tracking refs the
 * branch picker is showing), no `--tags`, no options at all. Fetch updates
 * remote-tracking refs only; the working tree and the index are untouched.
 */
function assertCodevalancheGitFetchInvocationAllowed(commandArgs: string[]) {
  if (commandArgs.length !== 1) throw new Error("codevalanche_git_fetch_operation_blocked")
  assertCodevalancheGitNamedArgument(commandArgs[0] || "", "remote")
}

function assertCodevalancheGitPullInvocationAllowed(commandArgs: string[]) {
  if (commandArgs.length !== 3 || commandArgs[0] !== "--ff-only") {
    throw new Error("codevalanche_git_pull_operation_blocked")
  }
  assertCodevalancheGitNamedArgument(commandArgs[1] || "", "remote")
  assertCodevalancheGitNamedArgument(commandArgs[2] || "", "branch")
}

function assertCodevalancheGitSymbolicRefInvocationAllowed(commandArgs: string[]) {
  if (
    commandArgs.length !== 3
    || commandArgs[0] !== "--quiet"
    || commandArgs[1] !== "--short"
    || !/^refs\/remotes\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/HEAD$/.test(commandArgs[2] || "")
  ) throw new Error("codevalanche_git_symbolic_ref_operation_blocked")
}

export function assertCodevalancheGitNamedArgument(value: string, kind: "branch" | "remote") {
  if (
    !value
    || value.length > 255
    || value.startsWith("-")
    || value.includes("..")
    || value.includes("@{")
    || /[\0-\x20\x7f~^:?*[\\]/.test(value)
    || (kind === "remote" && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value))
  ) throw new Error(`codevalanche_git_invalid_${kind}_name`)
}

/**
 * A worktree path, as this layer will accept one.
 *
 * Absolute only: a relative path is resolved against the process working
 * directory, which is not the thing the caller believes it is naming. The
 * option-leader check comes first because `--detach` is a perfectly good
 * relative path as far as a string test is concerned, and Git would read it as
 * an option.
 */
function assertCodevalancheGitWorktreePath(value: string) {
  if (
    !value
    || value.length > 4096
    || value.startsWith("-")
    || [...value].some((character) => {
      const code = character.charCodeAt(0)
      return code < 0x20 || code === 0x7f
    })
    || !(/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\\\"))
  ) throw new Error("codevalanche_git_invalid_worktree_path")
}

/**
 * `add` and `remove` were opened on 2026-08-27 by owner decision, on the model
 * Claude Code ships. Creating a worktree is ADDITIVE — it materializes a new
 * directory and does not touch anything that already exists — while removing
 * one is where work is lost. So removal is admitted HERE but refused by the
 * layer above unless that layer has proved the worktree holds no uncommitted
 * file and no commit that exists nowhere else. `prune`, `move`, `lock`,
 * `unlock` and `repair` stay refused, and so does any nested subcommand Git
 * adds tomorrow.
 *
 * WHY BY EXACT SHAPE AND NOT BY AN OPTION ALLOWLIST. `git worktree add` takes
 * options that change what it does to the REPOSITORY, not just to the new
 * directory: `-B` resets an existing branch to the start point, `--track`
 * rewrites upstream configuration, `--detach` produces a worktree on no branch
 * at all. Enumerating the harmless ones is the kind of list that grows a hole
 * the first time Git adds an option. Only the two invocations Codevalanche actually
 * issues are accepted, positionally.
 */
function assertCodevalancheGitWorktreeInvocationAllowed(commandArgs: string[]) {
  // Options are not accepted BEFORE the nested subcommand: `git worktree` takes
  // none there, so a leading `-x` can only be an attempt to move the token this
  // check reads.
  const nested = (commandArgs[0] || "").toLowerCase()
  if (!nested) throw new Error("codevalanche_git_worktree_subcommand_required")
  if (!ALLOWED_WORKTREE_SUBCOMMANDS.has(nested)) {
    throw new Error(`codevalanche_git_worktree_subcommand_blocked:${nested}`)
  }
  const rest = commandArgs.slice(1)

  if (nested === "list") {
    for (const value of rest) {
      if (!ALLOWED_WORKTREE_LIST_OPTIONS.has(value.toLowerCase())) {
        throw new Error(`codevalanche_git_worktree_option_blocked:${value.toLowerCase()}`)
      }
    }
    return
  }

  if (nested === "add") {
    // `add --quiet <path> <ref>` attaches an existing ref.
    if (rest.length === 3) {
      if (rest[0] !== "--quiet") throw new Error("codevalanche_git_worktree_shape_blocked:add")
      assertCodevalancheGitWorktreePath(rest[1] || "")
      assertCodevalancheGitNamedArgument(rest[2] || "", "branch")
      return
    }
    // `add --quiet -b <newBranch> <path> <startPoint>` creates one. `-b` fails
    // when the branch already exists, which is the behaviour Codevalanche wants:
    // silently moving an existing branch is what `-B` does, and `-B` is not
    // reachable from here.
    if (rest.length === 5) {
      if (rest[0] !== "--quiet" || rest[1] !== "-b") {
        throw new Error("codevalanche_git_worktree_shape_blocked:add")
      }
      assertCodevalancheGitNamedArgument(rest[2] || "", "branch")
      assertCodevalancheGitWorktreePath(rest[3] || "")
      assertCodevalancheGitNamedArgument(rest[4] || "", "branch")
      return
    }
    throw new Error("codevalanche_git_worktree_shape_blocked:add")
  }

  // `remove [--force] <path>`. `--force` is admitted because Git refuses to
  // remove a worktree with a modified file without it, and the caller reaches
  // this line only after the user has been shown what would be lost and has
  // said to discard it. Nothing else is accepted.
  if (rest.length === 1) {
    assertCodevalancheGitWorktreePath(rest[0] || "")
    return
  }
  if (rest.length === 2 && rest[0] === "--force") {
    assertCodevalancheGitWorktreePath(rest[1] || "")
    return
  }
  throw new Error("codevalanche_git_worktree_shape_blocked:remove")
}

function assertCodevalancheGitForEachRefInvocationAllowed(commandArgs: string[]) {
  let sawFormat = false
  for (const value of commandArgs) {
    if (value.startsWith("--format=")) {
      assertCodevalancheGitForEachRefFormatAllowed(value.slice("--format=".length))
      sawFormat = true
      continue
    }
    if (ALLOWED_FOR_EACH_REF_PATTERNS.has(value)) continue
    throw new Error(`codevalanche_git_for_each_ref_argument_blocked:${value.toLowerCase()}`)
  }
  // Without an explicit format Git falls back to its own default, which prints
  // whatever it prints; pinning the shape means pinning that it IS pinned.
  if (!sawFormat) throw new Error("codevalanche_git_for_each_ref_format_required")
}

function assertCodevalancheGitForEachRefFormatAllowed(format: string) {
  let index = 0
  while (index < format.length) {
    const character = format[index] as string
    if (character !== "%") {
      if (character === "\n" || character === "\r" || character === "\0") {
        throw new Error("codevalanche_git_for_each_ref_format_blocked:literal_control_character")
      }
      index += 1
      continue
    }
    const next = format[index + 1]
    if (next === "%") {
      index += 2
      continue
    }
    if (next === "(") {
      const close = format.indexOf(")", index + 2)
      if (close < 0) {
        throw new Error("codevalanche_git_for_each_ref_format_blocked:unterminated_atom")
      }
      const atom = format.slice(index + 2, close)
      if (!ALLOWED_FOR_EACH_REF_ATOMS.has(atom)) {
        throw new Error(`codevalanche_git_for_each_ref_format_blocked:${atom.toLowerCase() || "empty_atom"}`)
      }
      index = close + 1
      continue
    }
    const escape = format.slice(index + 1, index + 3)
    if (escape.length !== 2 || !ALLOWED_FOR_EACH_REF_ESCAPES.has(escape.toLowerCase())) {
      throw new Error(`codevalanche_git_for_each_ref_format_blocked:%${escape.toLowerCase() || "eof"}`)
    }
    index += 3
  }
}

function isGitSigningOption(value: string) {
  return value === "-S"
    || value.startsWith("-S")
    || value === "--gpg-sign"
    || value.startsWith("--gpg-sign=")
}
