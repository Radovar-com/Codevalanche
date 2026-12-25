import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetch, codevalancheRouteFetchWithin } from "../client-runtime/codevalancheRouteRequest.ts"
import { getCodevalancheAgentRunEvents, type CodevalancheAgentProtocolFetch } from "./codevalancheAgentProtocolClient.ts"
import { parseCodevalancheNativeRunStatus } from "./codevalancheAgentProtocolParsers.ts"

const readWithinDeadline = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

export { isAgentActionTimeout as isCodevalancheStopTimeout } from "../generated/contracts/agent-actions/index.ts"

/** Read the addressed run once. An events reply cannot attest to a queue pause. */
export async function readCodevalancheAgentStopResult(runId: string, fetchImpl?: CodevalancheAgentProtocolFetch) {
  const read = !fetchImpl || fetchImpl === codevalancheRouteFetch || fetchImpl === fetch ? readWithinDeadline : fetchImpl
  let httpOk = false
  const result = await getCodevalancheAgentRunEvents(runId, async (path, init) => {
    const response = await read(path, init)
    // The shared events reader returns the JSON payload even for unsuccessful HTTP responses.
    httpOk = response.ok === true
    return response
  })
  if (!httpOk || result?.ok !== true || result.runId !== runId || result.state?.runId !== runId
    || (result.error != null && result.error !== "") || !parseCodevalancheNativeRunStatus(result.state.status)
    || (result.events !== undefined && (!Array.isArray(result.events)
      || result.events.some(event => event?.runId !== runId)))) return undefined
  return { state: result.state, events: result.events }
}
