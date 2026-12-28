import { once } from "node:events"
import { randomUUID } from "node:crypto"
import path from "node:path"

import { AUTOMATION_DELIVERY_PROTOCOL_VERSION } from "../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { gradeObservation, startSatelliteProcess } from "../helpers/rustSatelliteHarness.mts"

/** One operation on the real delivery host, as the shell asks it: one process, one JSON line in, one line out. */
export async function askAutomationDeliveryHost(
  executablePath: string,
  profile: string,
  operation: { readonly type: string } & Record<string, unknown>,
): Promise<Record<string, any>> {
  const requestId = `desktop-${randomUUID()}`
  const host = startSatelliteProcess(executablePath, ["--state-root", path.join(profile, "automation-delivery")], { stdin: "pipe" })
  const closed = once(host.child, "close")
  try {
    host.write(`${JSON.stringify({ protocolVersion: AUTOMATION_DELIVERY_PROTOCOL_VERSION, requestId, operation })}\n`)
    host.closeStdin()
    const observation = await host.observeStdoutJsonLine(`automation delivery ${operation.type}`, 15_000)
    const response = gradeObservation<Record<string, any>>("automation-delivery", "response", observation, operation.type)
    await closed
    if (response.requestId !== requestId) throw new Error("the host answered another request")
    if (response.type !== "result") throw new Error(`the host refused ${operation.type}: ${response.code}`)
    return response.result
  } finally {
    host.stop()
  }
}
