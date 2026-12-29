import { recoveryOperation } from "./render-run-recovery.mjs"
import { queuedSteerOperation } from "./render-run-queued-steer.mjs"
import { promptQueueOperations } from "./render-prompt-queue.mjs"
import { workspaceCloseOperation } from "./read-run-operation.mjs"
import { protocolReads } from "./render-protocol-reads.mjs"
import { directOperations } from "./render-run-direct.mjs"
import { attachmentsOperations } from "./render-run-attachments.mjs"
import { passiveOperations } from "./render-run-passive.mjs"
import { runEventsOperation } from "./render-run-events.mjs"
import { steerOperation } from "./render-run-steer.mjs"
import { permissionOperation } from "./render-run-permission.mjs"
import { runCommands } from "./render-run-commands.mjs"
import { startOperation } from "./render-run-start.mjs"
import { runEventDetailOperation } from "./render-event-detail.mjs"
import { liveStreamOperation } from "./render-live-stream.mjs"
import { runStreams } from "./render-run-streams.mjs"

// Feed the generator and its mutation ledger from the same native declarations.
export function messageOperations(read) {
  const recoveryRead = recoveryOperation(read)
  const queuedSteer = queuedSteerOperation(read)
  const promptQueue = promptQueueOperations(read)
  const reads = protocolReads(read)
  const direct = directOperations(read)
  const attachments = attachmentsOperations(read)
  const passive = passiveOperations(read)
  const eventReads = runEventsOperation(read)
  const steer = steerOperation(read)
  const permission = permissionOperation(read)
  const commands = runCommands(read)
  const streams = runStreams(read)
  const startRun = startOperation(read, reads, streams)
  const workspaceClose = workspaceCloseOperation(read)
  const wireMessages = { "workspaces.close": workspaceClose, "runs.recoveryState": recoveryRead, "runs.queuedSteer": queuedSteer, ...promptQueue, "runs.start": startRun, ...reads, ...direct, ...attachments, ...passive, "runs.steer": steer, "runs.permissionMode": permission, ...commands, "runs.events": eventReads, ...streams }
  const local = { "live.stream": liveStreamOperation(read), "runs.events.detail": runEventDetailOperation(read) }
  const operations = { ...wireMessages, ...local }
  if (Object.keys(local).some(key => Object.hasOwn(wireMessages, key))) throw Error("Duplicate local operation")
  return { operations, wireMessages, local, recoveryRead, queuedSteer, promptQueue, reads, direct, attachments, passive, eventReads, steer, permission, commands, streams, startRun, workspaceClose }
}

// Reverse only the two adaptations made outside the service crate. Recovery
// declares the native route pattern. The host owns the tick attempt budget,
// which directOperations checks independently against its actual call.
export function nativeMessageDeclarations(read) {
  const { operations } = messageOperations(read)
  const recovery = operations["runs.recoveryState"]
  recovery.path = recovery.path.replace("{runId}", "[runId]")
  delete operations["promptQueue.tick"].policy.deadlines.clientAttempt
  return operations
}
