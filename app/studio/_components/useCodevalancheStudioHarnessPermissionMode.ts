"use client"

import { useEffect, useMemo, useState } from "react"

import type { CodevalancheHarnessPermissionModeReport } from "@/lib/agent/codevalancheHarnessPermissionModeReport"
import { runAfterCodevalancheStudioBootAdmission } from "@/lib/ui/codevalancheStudioBackgroundReads"
import {
  fetchCodevalancheStudioHarnessPermissionMode,
  readCodevalancheStudioRememberedHarnessMode,
  rememberCodevalancheStudioHarnessMode,
  resolveCodevalancheStudioEffectiveHarnessMode,
  type CodevalancheStudioHarnessModeStatus,
} from "./codevalancheStudioNativePermissionModel"

/** Where the harness would run: the binding its own setting is read for. */
export type CodevalancheStudioHarnessModeScope = {
  readonly workspaceId?: string | null
  readonly workspaceRoot: string | null
  readonly modelId: string | null
  readonly connectionId: string | null
}

/** Harnesses that can say their mode before a run (ZCode only says it inside a session). */
const READABLE_BEFORE_RUN = new Set(["claude-code", "codex"])

/**
 * The mode the harness itself starts in, while nothing is picked (owner, 11 Oct
 * 2026): read once per binding after boot admission, else this conversation's
 * latest run report, else the last report remembered for this harness,
 * connection and project. Presentation only; Send never waits for it.
 */
export function useCodevalancheStudioHarnessPermissionMode(input: {
  readonly harnessId: string | null
  readonly scope: CodevalancheStudioHarnessModeScope | null | undefined
  readonly reportedMode: CodevalancheHarnessPermissionModeReport | null | undefined
  /** False once a mode is picked: its own name is shown, nothing is read. */
  readonly enabled: boolean
}): { readonly mode: CodevalancheHarnessPermissionModeReport | null; readonly status: CodevalancheStudioHarnessModeStatus } {
  const { harnessId, enabled } = input
  const workspaceId = input.scope?.workspaceId ?? null
  const workspaceRoot = input.scope?.workspaceRoot ?? null
  const modelId = input.scope?.modelId ?? null
  const connectionId = input.scope?.connectionId ?? null
  const readKey = harnessId && workspaceRoot && modelId && READABLE_BEFORE_RUN.has(harnessId)
    ? JSON.stringify([harnessId, workspaceId, workspaceRoot, modelId, connectionId])
    : null
  const [fresh, setFresh] = useState<{ readonly key: string; readonly mode: CodevalancheHarnessPermissionModeReport | null | undefined } | null>(null)
  const [memoryVersion, setMemoryVersion] = useState(0)
  const freshKey = fresh?.key ?? null
  const freshMode = fresh && fresh.key === readKey ? fresh.mode : undefined
  const settled = !enabled || !readKey || freshKey === readKey

  useEffect(() => {
    if (!enabled || !readKey || !harnessId || !workspaceRoot || !modelId || freshKey === readKey) return
    const controller = new AbortController()
    void runAfterCodevalancheStudioBootAdmission(() => fetchCodevalancheStudioHarnessPermissionMode({
      workspaceId: workspaceId ?? undefined,
      workspaceRoot,
      modelId,
      harnessId,
      connectionId,
      signal: controller.signal,
    }), controller.signal).then((mode) => {
      if (!controller.signal.aborted) setFresh({ key: readKey, mode })
    }, () => { /* Aborted: the next binding reads its own. */ })
    return () => controller.abort()
  }, [enabled, readKey, freshKey, harnessId, workspaceId, workspaceRoot, modelId, connectionId])

  const remembered = useMemo(() => {
    void memoryVersion // re-read after this hook remembered a newer report
    return readCodevalancheStudioRememberedHarnessMode({ harnessId, connectionId, workspaceRoot })
  }, [harnessId, connectionId, workspaceRoot, memoryVersion])
  const mode = resolveCodevalancheStudioEffectiveHarnessMode({
    harnessId,
    fresh: freshMode,
    reported: input.reportedMode,
    remembered,
  })

  // What the harness said last is what it is remembered as saying.
  const unremembered = mode && JSON.stringify(mode) !== JSON.stringify(remembered) ? JSON.stringify(mode) : null
  useEffect(() => {
    if (!unremembered) return
    rememberCodevalancheStudioHarnessMode({ harnessId, connectionId, workspaceRoot }, JSON.parse(unremembered) as unknown as CodevalancheHarnessPermissionModeReport)
    setMemoryVersion((version) => version + 1)
  }, [unremembered, harnessId, connectionId, workspaceRoot])

  return { mode, status: settled || mode ? "ready" : "loading" }
}
