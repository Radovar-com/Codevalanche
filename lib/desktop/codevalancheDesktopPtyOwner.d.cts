/**
 * Types for the canonical PTY ownership leaf.
 *
 * The implementation lives in `codevalancheDesktopPtyOwner.cjs` and is the single
 * runtime copy: the Electron main process stamps with it and the renderer
 * describes with it, so a tab cannot say one thing while the host believes
 * another.
 */

export type CodevalancheDesktopPtyOwnerKind = "user" | "agent"

export type CodevalancheDesktopPtyOwnerSeam = "user_terminal_ui" | "agent_run"

/**
 * A stamped session owner.
 *
 * `seam` names the code path that created the session; `kind` is derived from
 * it and the two must agree, which is what makes a half-forged stamp fail
 * validation instead of rendering as an agent.
 */
export type CodevalancheDesktopPtyOwner =
  | {
    kind: "user"
    seam: "user_terminal_ui"
    agentId: null
    agentLabel: null
    agentRunId: null
  }
  | {
    kind: "agent"
    seam: "agent_run"
    agentId: string
    agentLabel: string
    agentRunId: string
  }

/** What an agent-run registry must return for a run to own a terminal. */
export type CodevalancheDesktopPtyAgentRunRecord = {
  runId: string
  agentId: string
  agentLabel?: string | null
  active: boolean
}

/** Takes no arguments by design: nothing a caller sends can influence it. */
export declare function mintCodevalancheDesktopPtyUserOwner(): CodevalancheDesktopPtyOwner

/** Throws `codevalanche_pty_unknown_agent_run` for an absent or finished run. */
export declare function mintCodevalancheDesktopPtyAgentOwner(
  record: CodevalancheDesktopPtyAgentRunRecord | null | undefined,
): CodevalancheDesktopPtyOwner

export declare function isCodevalancheDesktopPtyOwner(
  value: unknown,
): value is CodevalancheDesktopPtyOwner

export declare function assertCodevalancheDesktopPtyOwner(
  value: unknown,
): CodevalancheDesktopPtyOwner

export declare function describeCodevalancheDesktopPtyOwner(value: unknown): string

export declare function detailCodevalancheDesktopPtyOwner(value: unknown): string

export declare const CODEVALANCHE_DESKTOP_PTY_OWNER_SEAMS: {
  readonly userTerminalUi: "user_terminal_ui"
  readonly agentRun: "agent_run"
}

export declare const CODEVALANCHE_DESKTOP_PTY_OWNER_KINDS: readonly CodevalancheDesktopPtyOwnerKind[]

export declare const CODEVALANCHE_PTY_OWNER_REQUIRED: "codevalanche_pty_owner_required"
export declare const CODEVALANCHE_PTY_OWNER_INVALID: "codevalanche_pty_owner_invalid"
export declare const CODEVALANCHE_PTY_UNKNOWN_AGENT_RUN: "codevalanche_pty_unknown_agent_run"
export declare const CODEVALANCHE_PTY_AGENT_RUNS_UNAVAILABLE: "codevalanche_pty_agent_runs_unavailable"
