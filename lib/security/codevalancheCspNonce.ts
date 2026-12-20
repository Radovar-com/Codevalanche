import { headers } from "next/headers"

import { CODEVALANCHE_CSP_NONCE_REQUEST_HEADER } from "./codevalancheContentSecurityPolicy.ts"

/**
 * This request's script nonce, minted by `proxy.ts` (S1-CSP). An inline
 * `<script>` the app renders itself carries it, or the page's policy refuses
 * it. Reading the request headers makes the page render per request, which a
 * per-request nonce requires anyway.
 */
export async function readCodevalancheCspNonce(): Promise<string | undefined> {
  return (await headers()).get(CODEVALANCHE_CSP_NONCE_REQUEST_HEADER) ?? undefined
}
