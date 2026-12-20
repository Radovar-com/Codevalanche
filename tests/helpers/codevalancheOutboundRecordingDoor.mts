import assert from "node:assert/strict"

import {
  createCodevalancheOutboundFetch,
  createCodevalancheOutboundHttpClient,
  type CodevalancheOutboundDispatchPlan,
} from "../../lib/runtime/codevalancheOutboundHttpClient.ts"

/**
 * A REAL Codevalanche outbound door with only its two designed injection points
 * stubbed: DNS resolution and the final socket dispatch. URL parsing, method
 * and header policy, request-body normalization and the byte budget all run
 * unmodified, so `plan.body` is the exact byte sequence the door was about to
 * write to the socket.
 *
 * Tests assert on those bytes rather than on a helper's return value, because
 * a provider can build a perfectly correct object and still send something else.
 */

/** Public per classifyCodevalancheOutboundAddress; the remote_api class refuses anything else. */
const PUBLIC_TEST_ADDRESS = "93.184.216.34"

export type CodevalancheRecordingOutboundDoor = {
  readonly plans: CodevalancheOutboundDispatchPlan[]
  readonly outboundFetch: (url: string, init?: Record<string, unknown>) => Promise<Response>
}

export function createRecordingOutboundDoor(
  respond: (plan: CodevalancheOutboundDispatchPlan, index: number) => Response,
): CodevalancheRecordingOutboundDoor {
  const plans: CodevalancheOutboundDispatchPlan[] = []
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: PUBLIC_TEST_ADDRESS, family: 4 as const }],
    dispatch: async (plan) => {
      plans.push(plan)
      return respond(plan, plans.length - 1)
    },
  })
  const doorFetch = createCodevalancheOutboundFetch("remote_api", client)
  return {
    plans,
    outboundFetch: (url, init) => doorFetch(url, init as never),
  }
}

export function decodeDispatchedJson(
  plan: CodevalancheOutboundDispatchPlan,
): Record<string, unknown> {
  assert.ok(plan.body !== null, "the dispatch plan must carry a request body")
  return JSON.parse(new TextDecoder().decode(plan.body)) as Record<string, unknown>
}
