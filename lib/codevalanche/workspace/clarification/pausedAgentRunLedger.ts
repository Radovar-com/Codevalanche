import type { ZodType } from "zod"

import { createBoundedJsonLedger } from "../workspaceLedger.ts"
import {
  PausedRunSchema,
  PausedRunsDocumentSchema,
  type PausedRun,
  type PausedRunsDocument,
} from "./pausedAgentRunSchema.ts"
import { retainPausedAgentRuns } from "./pausedAgentRunRetention.ts"

export const pausedAgentRunLedger = createBoundedJsonLedger<PausedRun, PausedRunsDocument>({
  relativePath: ".creator/paused-agent-runs.json",
  entrySchema: PausedRunSchema as unknown as ZodType<PausedRun>,
  max: 20,
  dedupKey: (entry) => entry.id,
  retainEntries: retainPausedAgentRuns,
  document: {
    schema: PausedRunsDocumentSchema as unknown as ZodType<PausedRunsDocument>,
    getEntries: (document) => document.pausedRuns,
    build: ({ workspaceId, entries, previousDocument }) => ({
      workspaceId: workspaceId ?? previousDocument?.workspaceId ?? "legacy:unknown",
      pausedRuns: entries,
    }),
  },
})
