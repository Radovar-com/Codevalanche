import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
type Fetcher = (url: string, init: RequestInit) => Promise<Response>

type KeptAnswer = { readonly status: number; readonly headers: [string, string][]; readonly text: string }

/**
 * A RETRY READS AGAIN ONLY WHAT FAILED (speed audit item 5, 2026-11-08).
 *
 * On the owner's boots the account goes from its offline snapshot to online
 * about a second in, and a project read answered in that instant was refused
 * (`503 state_changed`). `recoverStudioRead` then ran the WHOLE bootstrap
 * again 250 ms later: the project list (0.4-1.3 s), the saved-session read
 * (0.4 s, 6.2 s once) and the project itself, every boot, for one refused
 * read (16:05 boot of 8 Nov: first round done at 1.05 s, second at 1.9 s).
 *
 * This keeps, for ONE bootstrap of ONE identity and route, the GET answers
 * that came back complete and `ok: true`, so the next attempt asks only for
 * what did not. It never keeps a refusal, a partial body or a non-GET, and it
 * is emptied as soon as the bootstrap settles or its effect is torn down: an
 * account change remounts the selector, and "Try again" starts a fresh one. A
 * retry because the selection was MISSING (a registry still catching up) is
 * not served from it either: `clear()` runs before that retry.
 *
 * The kept copy is the body TEXT, read only after it arrived in full: a stored
 * `Response` clone could still be errored later by the aborted attempt's signal.
 *
 * A `503 state_changed` retry keeps what was read just before the session
 * moved (offline snapshot to online). That is deliberate: the memo belongs to
 * one tenant, user and session generation, so those are the same local
 * project records; another account remounts the selector with a fresh memo.
 */
export function createCodevalancheStudioBootstrapAnswers(
  // Called without a receiver: the browser's fetch refuses any object but window.
  fetcher: Fetcher = (url, init) => codevalancheRouteFetch(url, init),
) {
  const kept = new Map<string, KeptAnswer>()
  let open = true
  const read: Fetcher = async (url, init) => {
    const answer = kept.get(url)
    if (answer) return new Response(answer.text, { status: answer.status, headers: answer.headers })
    const response = await fetcher(url, init)
    if (open && response.ok && (init.method ?? "GET").toUpperCase() === "GET") {
      void response.clone().text().then((text) => {
        if (!open) return
        try {
          if ((JSON.parse(text) as { ok?: unknown } | null)?.ok !== true) return
        } catch { return }
        kept.set(url, { status: response.status, headers: [...response.headers], text })
      }, () => { /* An aborted or broken body is simply not kept. */ })
    }
    return response
  }
  return {
    read,
    /**
     * Drops what is kept and goes on keeping: for a retry that exists to read a
     * registry that had not caught up yet, where a kept list would be the
     * stale one (the bootstrap's missing-selection retry).
     */
    clear() {
      kept.clear()
    },
    /** Drops every kept answer and keeps nothing more. */
    forget() {
      open = false
      kept.clear()
    },
    /** False once forgotten: such a memo is never handed to another attempt. */
    keeping() {
      return open
    },
  }
}
export type CodevalancheStudioBootstrapAnswers = ReturnType<typeof createCodevalancheStudioBootstrapAnswers>
