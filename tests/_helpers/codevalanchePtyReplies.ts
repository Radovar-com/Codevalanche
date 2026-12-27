type PlanInput = {
  workspaceRoot: string
  workspaceId?: string | null
  cwd?: string
  shell?: "powershell" | "cmd" | "git-bash" | "bash" | "zsh"
  cols?: number
  rows?: number
}

const owner = { kind: "user", seam: "user_terminal_ui", agentId: null, agentLabel: null, agentRunId: null }
const totalDrops = { droppedBytes: 0, droppedChunks: 0 }
const startedAt = "2026-01-01T00:00:00.000Z"
const endedAt = "2026-01-01T00:01:00.000Z"
const environment = { allowedNames: [], refusedNames: [], withheldCount: 0 }
const shells = {
  powershell: { executable: "powershell.exe", args: ["-NoProfile"] },
  cmd: { executable: "cmd.exe", args: ["/d", "/q"] },
  "git-bash": { executable: "bash.exe", args: ["-l", "-i"] },
  bash: { executable: "/bin/bash", args: ["-l"] },
  zsh: { executable: "/bin/zsh", args: ["-l"] },
}

export function plan(request: PlanInput, blocked = false) {
  const shell = request.shell ?? "powershell"
  const { workspaceRoot, cwd = workspaceRoot } = request
  return {
    workspaceRoot, cwd, shell, owner, invocation: shells[shell],
    risk: blocked ? "blocked" : "allow", reason: blocked ? "blocked" : null,
    cols: blocked ? 0 : Math.min(1000, Math.max(2, request.cols ?? 80)),
    rows: blocked ? 0 : Math.min(1000, Math.max(1, request.rows ?? 24)),
  }
}

export function live(sessionId: string, request: PlanInput) {
  return {
    sessionId, owner, shell: request.shell ?? "powershell", cwd: request.cwd || request.workspaceRoot,
    workspaceRoot: request.workspaceRoot, workspaceId: request.workspaceId ?? null,
    pid: 4242, startedAt, producedBytes: 0, totalDrops, redactedSpans: 0, nativeOperationResults: [],
    scrollbackBytes: 0, retainedFromOffset: 0, redactionFingerprints: [], redactionFailedBytes: 0,
  }
}

export function start(sessionId: string) {
  return { ok: true, sessionId, pid: 4242, startedAt, owner, environment }
}

export function ended(liveRow: ReturnType<typeof live>, exitCode: number | null, closedByUser: boolean, producedBytes = 0) {
  const { sessionId, cwd, workspaceRoot, workspaceId, shell, pid } = liveRow
  return {
    sessionId, state: "ended", owner, shell, cwd, workspaceRoot, workspaceId, pid, startedAt, endedAt,
    exitCode, signal: null, closedByUser, producedBytes, totalDrops, redactedSpans: 0, nativeOperationResults: [],
  }
}

export function exit(sessionId: string, exitCode: number, closedByUser: boolean) {
  return {
    type: "exit", sessionId, exitCode, signal: null, endedAt, closedByUser, totalDrops,
    redactedSpans: 0, nativeOperationResults: [], redactionFailedBytes: 0,
  }
}

export function closed(sessionId: string) {
  return { ok: true, sessionId, cancelledBeforeSpawn: false, closed: true, pid: 4242 }
}

export function replay(requestedFromOffset: number, text: string, unknown = false) {
  const bytes = new TextEncoder().encode(text)
  const producedBytes = unknown ? 0 : bytes.length
  const base = { requestedFromOffset, producedBytes, retainedFromOffset: 0, missingBytes: 0 }
  if (unknown || requestedFromOffset > producedBytes) return {
    ok: true, replay: { ...base, status: unknown ? "unknown_session" : "ahead_of_production",
      fromOffset: null, toOffset: null, data: "" },
  }
  return { ok: true, replay: { ...base, status: "exact", fromOffset: requestedFromOffset,
    toOffset: producedBytes, data: new TextDecoder().decode(bytes.slice(requestedFromOffset)) } }
}
