import { codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"

// 28 Nov 2026 (Ș3): a server that takes the connection and never answers
// counts as not up after 5 s, instead of holding the preview forever.
const requestRouteWithin = codevalancheRouteFetchWithin(5_000)
/**
 * "Run it in the browser" (Maintainer, 3 Nov 2026): the answer said the app was up
 * on http://127.0.0.1:3401 and he had to click it. An answer that finishes
 * while it is on screen and names a local address with a port opens it once,
 * where Settings ▸ Browser sends local links. Answers read back from history
 * never open anything: only one seen streaming here does.
 */
export function findCodevalancheStudioLocalPreviewUrl(text: string): string | null {
  for (const match of text.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d{2,5}[^\s)\]>"'`]*/giu)) {
    const url = match[0].replace(/[.,;:!?]+$/u, "")
    try { new URL(url); return url } catch { /* not an address */ }
  }
  return null
}

const PROBE_TRIES = 8
const PROBE_GAP_MS = 2_000

/**
 * Whether something answers at the address. Sol, 1.1.17: the side browser opened
 * itself on an address the answer named while nothing served it ("refused to
 * connect"). A server still starting gets a few seconds; one that never answers
 * is not opened. An opaque answer is an answer: the page's own content is not read.
 */
export async function waitForCodevalancheStudioLocalPreview(url: string, input: {
  fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; tries?: number
} = {}): Promise<boolean> {
  const fetcher = input.fetch ?? requestRouteWithin
  const sleep = input.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const tries = input.tries ?? PROBE_TRIES
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt > 0) await sleep(PROBE_GAP_MS)
    try {
      await fetcher(url, { mode: "no-cors", cache: "no-store" })
      return true
    } catch { /* Refused or not up yet. */ }
  }
  return false
}
