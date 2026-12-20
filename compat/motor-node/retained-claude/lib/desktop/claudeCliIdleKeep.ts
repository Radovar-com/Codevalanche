/**
 * C6 (owner, 22 Oct 2026): a Claude child stays between turns, as `claude`
 * stays open in the terminal between prompts.
 *
 * F3 already parks a child while its background work lives and the next
 * message of the session adopts it (claudeCliSessionProcess.ts,
 * claudeCliBackgroundWorkLifecycle.ts). Without background work the run used
 * to close stdin, and the next message paid a cold start (spawn, `--resume`,
 * init, MCP start). Now a parkable run with nothing in the background parks
 * its child IDLE too, under a hold this module owns:
 *
 *   - the hold lasts {@link CLAUDE_CLI_IDLE_KEEP_TTL_MS} (an unref'd timer: it
 *     never keeps the app alive by itself) and is renewed by every park;
 *   - at most {@link CLAUDE_CLI_IDLE_KEEP_MAX_CHILDREN} children are held
 *     across all conversations; parking one more lets the least recently
 *     parked one go;
 *   - a hold that ends only lets the child DRAIN (stdin is ended once nothing
 *     runs: the parked reader's own rule), never kills a turn;
 *   - everything that already ends a parked child still does, held or not:
 *     another credential or launch (fingerprint mismatch at the next claim),
 *     sign-out or account switch (the park's identity registration),
 *     deleting the conversation or removing the project
 *     (`retireClaudeCliSessionProcessesForConversation`), quitting.
 *
 * This module knows nothing of the park itself: the parked reader asks
 * {@link holdsClaudeCliIdleChild} before it drains and hands over the drain to
 * run when the hold ends.
 */

type IdleHold = {
  timer: ReturnType<typeof setTimeout> | null
  drain: (() => void) | null
  readonly forget: () => void
  readonly onEnd?: (reason: "ttl" | "lru") => void
}

/** How long an idle child waits for the next message of its conversation. */
const CLAUDE_CLI_IDLE_KEEP_TTL_MS = 10 * 60_000
/** How many idle children may wait at once, across every conversation. */
const CLAUDE_CLI_IDLE_KEEP_MAX_CHILDREN = 4

type IdleKeepState = { ttlMs: number; maxChildren: number; readonly holds: Map<object, IdleHold> }

// One registry per process, not per module copy (as the parked registry).
const IDLE_KEEP_CELL = Symbol.for("codevalanche.desktop.claudeCli.idleKeep.v1")

function state(): IdleKeepState {
  const cell = globalThis as typeof globalThis & { [IDLE_KEEP_CELL]?: IdleKeepState }
  cell[IDLE_KEEP_CELL] ??= { ttlMs: CLAUDE_CLI_IDLE_KEEP_TTL_MS, maxChildren: CLAUDE_CLI_IDLE_KEEP_MAX_CHILDREN, holds: new Map() }
  return cell[IDLE_KEEP_CELL]
}

/** The parked reader's question before it drains: true keeps the child, and `drain` runs when the hold ends. */
export function holdsClaudeCliIdleChild(child: object, drain: () => void): boolean {
  const hold = state().holds.get(child)
  if (!hold) return false
  hold.drain = drain
  return true
}
