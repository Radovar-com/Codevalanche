import { spawn, type ChildProcess, type ChildProcessByStdio, type SpawnOptionsWithStdioTuple, type StdioPipe } from "node:child_process"
import type { Readable, Writable } from "node:stream"
import { codevalancheDesktopPlatform } from "./codevalancheDesktopPlatform.ts"

/**
 * #73 (BUGURI-LIVE round 6, 11 Oct 2026), for every harness the sidecar
 * spawns itself (owner, 11 Oct: a rule for one harness is a rule for all). On
 * macOS and Linux a harness child -- `claude`, the Codex app-server, the ZCode
 * app-server, `gemini` -- is launched `detached`, the leader of its own process
 * group, so Stop can end the whole tree with one group signal (1d47f8470). The
 * other side of that: a group leader does not die with the sidecar. A sidecar
 * that crashed, was killed or quit left each such child -- its turn still
 * running, its preview server still bound -- orphaned under init.
 *
 * Two guards, both keyed on the groups this module was told about, never on a
 * process name:
 *   - the sidecar's own `exit` (a crash, `process.exit`, the end of the loop)
 *     ends every tracked group synchronously, the way the kernel host pool ends
 *     its hosts (`codevalancheNativeKernelHostPool.ts`);
 *   - a death no listener sees (SIGKILL, a signal's default action, an OOM
 *     kill) is caught by one small watcher per sidecar: a POSIX `sh`, in its
 *     own session, that holds the read end of a pipe only the sidecar writes.
 *     The kernel closes that pipe when the sidecar dies, however it dies, and
 *     the watcher then ends every group still on its list. It is told `+pgid`
 *     when a child starts and `-pgid` when its group is gone.
 *
 * A group is forgotten only once it is EMPTY (signal 0 answers ESRCH): a root
 * can exit while a descendant still holds its group, and a group id cannot be
 * reused while any member lives. Windows is untouched: the host's job object
 * already ends the tree with the sidecar. A child the native host owns is the
 * host's to end and is never handed here.
 */

const WATCHER_SCRIPT = [
  "set -f",
  "groups=' '",
  "while IFS= read -r line; do",
  "  case \"$line\" in",
  "    +[0-9]*) groups=\"$groups${line#+} \" ;;",
  "    -[0-9]*) kept=' '; for g in $groups; do [ \"$g\" = \"${line#-}\" ] || kept=\"$kept$g \"; done; groups=\"$kept\" ;;",
  "  esac",
  "done",
  "for g in $groups; do kill -s KILL -- \"-$g\" 2>/dev/null; done",
].join("\n")

type GuardState = {
  groups: Set<number>
  watcher: ChildProcess | null
  exitHookInstalled: boolean
}

// One process-wide cell (Next can load this module twice). Its key predates the
// lift out of the Claude adapter and is kept, so every copy shares one list.
const guardCell = globalThis as typeof globalThis & { __codevalancheClaudeCliUnixGroupGuard?: GuardState }
function state(): GuardState {
  return guardCell.__codevalancheClaudeCliUnixGroupGuard ??= { groups: new Set(), watcher: null, exitHookInstalled: false }
}

function isValidGroupId(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1 && pid <= 2_147_483_647
}

function groupIsEmpty(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

function tell(line: string): void {
  const watcher = ensureWatcher()
  try { watcher?.stdin?.write(`${line}\n`) } catch { /* a dead watcher is replaced on the next start */ }
}

function ensureWatcher(): ChildProcess | null {
  const current = state()
  if (current.watcher && current.watcher.exitCode === null && current.watcher.signalCode === null && !current.watcher.killed) {
    return current.watcher
  }
  let watcher: ChildProcess
  try {
    watcher = spawn("/bin/sh", ["-c", WATCHER_SCRIPT, "codevalanche-harness-group-watch"], {
      detached: true,
      env: {} as NodeJS.ProcessEnv, // it needs nothing of the sidecar's environment
      shell: false,
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    })
  } catch {
    current.watcher = null
    return null
  }
  current.watcher = watcher
  const forget = () => { if (state().watcher === watcher) state().watcher = null }
  watcher.once("exit", forget)
  watcher.once("error", forget)
  watcher.stdin?.on?.("error", forget)
  // The watcher must neither keep the sidecar alive nor be waited for.
  watcher.unref?.()
  ;(watcher.stdin as { unref?: () => void } | null)?.unref?.()
  // A replacement watcher learns every group still alive.
  for (const pgid of current.groups) {
    try { watcher.stdin?.write(`+${pgid}\n`) } catch { /* see tell() */ }
  }
  return watcher
}

/** Ends every tracked group now. Synchronous by design: it runs inside `exit`. */
export function endTrackedCodevalancheUnixProcessGroups(): void {
  const current = state()
  const groups = [...current.groups]
  current.groups.clear()
  for (const pgid of groups) {
    try { process.kill(-pgid, "SIGKILL") } catch { /* already gone; nobody is left to tell */ }
  }
}

function installExitHook(): void {
  const current = state()
  if (current.exitHookInstalled) return
  current.exitHookInstalled = true
  process.on("exit", endTrackedCodevalancheUnixProcessGroups)
}

/**
 * Tracks the process group a detached Unix harness child leads, so it dies
 * with the sidecar. A no-op on Windows and for a child without a usable pid.
 */
export function guardCodevalancheUnixProcessGroup(
  child: { pid?: number; once?: (event: "exit", listener: () => void) => unknown },
  platform: NodeJS.Platform = process.platform,
): void {
  if (codevalancheDesktopPlatform(platform).process.treeTermination !== "posix_process_group" || !isValidGroupId(child.pid)) return
  const pgid = child.pid
  const current = state()
  // Groups that emptied since they were tracked are dropped first.
  for (const tracked of [...current.groups]) {
    if (tracked !== pgid && groupIsEmpty(tracked)) {
      current.groups.delete(tracked)
      tell(`-${tracked}`)
    }
  }
  installExitHook()
  tell(`+${pgid}`) // before it joins the set: a watcher started by this line learns the others, then this one
  current.groups.add(pgid)
  child.once?.("exit", () => {
    if (!groupIsEmpty(pgid)) return
    if (state().groups.delete(pgid)) tell(`-${pgid}`)
  })
}

/**
 * The one way the sidecar spawns a harness child itself (the Codex and ZCode
 * app-servers, `gemini`): exactly `spawn`, plus the guard above the moment a
 * `detached` child exists. A child the native host owns never comes through
 * here; Claude Code's own spawn calls the guard directly.
 */
export function spawnCodevalancheGuardedHarnessChild(
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioPipe>,
): ChildProcessByStdio<Writable, Readable, Readable> {
  const child = spawn(command, [...args], options)
  if (options.detached) guardCodevalancheUnixProcessGroup(child)
  return child
}
