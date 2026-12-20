import fs from "node:fs"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"

export function parseCodevalancheAgentEventLine(line: string, lineNumber: number): CodevalancheAgentEvent {
  try {
    return JSON.parse(line) as CodevalancheAgentEvent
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
