/**
 * 1.1.73.4: what changes when the Coordinator starts, steers or ends a turn of
 * an agent whose window is open. The window reads its runs again on every
 * change, so the live turn (its text and Stop) shows at once instead of only
 * after the turn ended. `null`: not one of the Coordinator's agents.
 */
export function agentChatCoordinatorWorkerKey(task: {
  readonly state: string
  readonly nativeWorking?: boolean | null
  readonly updatedAt?: string | null
  readonly roundCount?: number | null
} | null | undefined): string | null {
  if (!task) return null
  return [task.state, String(task.nativeWorking ?? ""), task.updatedAt ?? "", String(task.roundCount ?? "")].join("\u001f")
}
