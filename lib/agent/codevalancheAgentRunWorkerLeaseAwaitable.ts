import type { CodevalancheAgentDurableWriter } from "./codevalancheAgentDurableWriterClient.ts"
import { CodevalancheDurableWriterError, type LeaseMutationReceipt, type WriterAdmission } from "./codevalancheAgentDurableWriterProtocol.ts"
import { CODEVALANCHE_AGENT_RUN_WORKER_HEARTBEAT_MS } from "./codevalancheAgentRunWorkerLease.ts"
import type { CodevalancheAgentToolOperationRuntimeIdentity } from "./codevalancheAgentToolOperationEnvelope.ts"

async function admitted<T>(take: () => WriterAdmission<T>): Promise<T> {
  for (;;) {
    const result = take()
    if (result.status === "admitted") return result.committed
    if (result.status === "refused") throw new CodevalancheDurableWriterError(`durable_writer_${result.reason}`, "not_submitted")
    await result.ready
  }
}

/** One pending heartbeat per handle; the timer itself performs no filesystem operation. */
export async function claimCodevalancheAgentRunWorkerLeaseAwaitable(input: {
  writer: CodevalancheAgentDurableWriter; runId: string; runtimeIdentity: CodevalancheAgentToolOperationRuntimeIdentity
}): Promise<{ release(): Promise<LeaseMutationReceipt> }> {
  const expected = await admitted(() => input.writer.tryClaimWorkerLease({ runId: input.runId, runtimeIdentity: input.runtimeIdentity }))
  let pending: Promise<void> | null = null
  let failure: unknown = null
  let releasing: Promise<LeaseMutationReceipt> | null = null
  const heartbeat = setInterval(() => {
    if (pending || releasing || failure) return
    pending = admitted(() => input.writer.tryRefreshWorkerLease(expected)).then(result => {
      if (result.status !== "refreshed") clearInterval(heartbeat)
    }, error => { failure = error; clearInterval(heartbeat) }).finally(() => { pending = null })
  }, CODEVALANCHE_AGENT_RUN_WORKER_HEARTBEAT_MS)
  heartbeat.unref?.()
  return {
    release() {
      if (releasing) return releasing
      clearInterval(heartbeat)
      releasing = (async () => {
        await pending
        if (failure) throw failure
        return admitted(() => input.writer.tryReleaseWorkerLease(expected))
      })()
      void releasing.catch(() => undefined)
      return releasing
    },
  }
}
