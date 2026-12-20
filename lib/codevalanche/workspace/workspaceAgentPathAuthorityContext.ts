import { AsyncLocalStorage } from "node:async_hooks"

/**
 * LM-I — the permission mode IS the barrier.
 *
 * Owner ruling 2026-08-12 (WO §LM-I): a model the user selected must be as free
 * as the agent the user is talking to, and the ONLY place consent lives is the
 * permission mode the user picked (`ask` / `edit` / `plan` / `full`). Hardcoded
 * path lists that hold an opinion the user already overruled are barriers
 * Codevalanche invented, not protections the user asked for.
 *
 * This module carries the run's mode to the pure path predicates, which have no
 * other way to learn it (they take a path and nothing else, and are called from
 * ~20 modules). It is deliberately NOT a bypass flag: the scope is entered by
 * the run with the mode the user actually chose, and every question asked
 * outside a scope answers with the pre-ruling behavior.
 *
 * Fail-closed by construction: absent context, unknown mode, and every mode
 * other than `full` all resolve to "protected". There is no arm that turns an
 * unknown into a yes.
 */

export type CodevalancheWorkspaceAgentPathAuthorityMode = "ask" | "edit" | "plan" | "full"

export type CodevalancheWorkspaceAgentPathAuthority = Readonly<{
  /** The mode the USER selected for this run — never a provider's opinion. */
  permissionMode: CodevalancheWorkspaceAgentPathAuthorityMode
}>

const activeAuthority = new AsyncLocalStorage<CodevalancheWorkspaceAgentPathAuthority>()

export async function runWithCodevalancheWorkspaceAgentPathAuthority<T>(
  authority: CodevalancheWorkspaceAgentPathAuthority,
  operation: () => Promise<T>,
): Promise<T> {
  return activeAuthority.run(authority, operation)
}

export function getActiveCodevalancheWorkspaceAgentPathAuthority():
  CodevalancheWorkspaceAgentPathAuthority | null {
  return activeAuthority.getStore() ?? null
}

/**
 * Whether THIS run may reach paths that carry the user's own credentials
 * (`.env*`, `secrets/`, ssh/cloud config) and Codevalanche's internal workspace
 * state (`.git/`, `.creator/`, `.codex-run/`).
 *
 * True only under Full access, which is the mode whose own description is
 * "reduce prompts" — the user's explicit statement that this run acts without
 * being second-guessed. Under ask/edit the run still meets the pre-ruling
 * protection, because those modes mean the user wants to be consulted, and a
 * silent credential read is the opposite of consulting them.
 */
export function isCodevalancheWorkspaceAgentUnrestrictedPathRun(
  authority: CodevalancheWorkspaceAgentPathAuthority | null = getActiveCodevalancheWorkspaceAgentPathAuthority(),
): boolean {
  return authority?.permissionMode === "full"
}
