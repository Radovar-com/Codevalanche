import fs from "node:fs"
import { z } from "zod"
import { isRecord } from "../isRecord.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"

// Validate the envelope only. Older payload versions go to the upcaster and
// unfamiliar kinds must reach the reducer for its forward-compatibility check.
function isJournalEvent(value: unknown): value is CodevalancheAgentEvent {
  return isRecord(value) && value.v === 1
    && typeof value.runId === "string" && value.runId.length > 0
    && typeof value.seq === "number" && Number.isSafeInteger(value.seq) && value.seq > 0
    && typeof value.kind === "string" && value.kind.length > 0
    && typeof value.ts === "string" && value.ts.length > 0
    && typeof value.payloadV === "number" && Number.isSafeInteger(value.payloadV) && value.payloadV >= 0
    && Object.hasOwn(value, "payload")
}

// Preserve the exact object. Reconstructing a row could strip fields needed on replay.
const journalEvent = z.custom<CodevalancheAgentEvent>(isJournalEvent)

export function parseCodevalancheAgentEventLine(line: string, lineNumber: number): CodevalancheAgentEvent {
  try {
    return journalEvent.parse(JSON.parse(line))
  } catch {
    throw new Error(`invalid_codevalanche_agent_event_jsonl_line:${lineNumber}`)
  }
}

export function fileSizeOrZero(filePath: string) {
  try {
    return fs.statSync(/*turbopackIgnore: true*/ filePath).size
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return 0
    throw error
  }
}
