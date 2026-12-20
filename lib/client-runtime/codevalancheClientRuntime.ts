/**
 * Shared Codevalanche client runtime used by Studio and the native companion.
 *
 * It owns client-side operation semantics only. Transport adapters retain
 * authentication and endpoint details. Event arrays are returned byte/order
 * preserving: this layer never filters, sorts, retries or interprets harness
 * output.
 */

import type { CodevalancheClientRecoveryDecision } from "./companionClientRecovery.contract";
export type { CodevalancheClientRecoveryDecision } from "./companionClientRecovery.contract";

export interface CodevalancheClientRuntimeTransport {
  listRuns?: () => Promise<unknown>;
  readRunEvents?: (runId: string) => Promise<unknown>;
  cancelRun?: (runId: string, reason?: string) => Promise<unknown>;
  recoverRun?: (runId: string, decision: CodevalancheClientRecoveryDecision) => Promise<unknown>;
}

export interface CodevalancheClientRunListResult {
  runs: unknown[];
  response: unknown;
}

export interface CodevalancheClientRunEventsResult {
  events: unknown[];
  response: unknown;
}

export class CodevalancheClientRuntimeError extends Error {
  readonly code: "run_id_invalid" | "operation_unsupported" | "response_invalid";

  constructor(code: CodevalancheClientRuntimeError["code"], message: string) {
    super(message);
    this.name = "CodevalancheClientRuntimeError";
    this.code = code;
  }
}

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;

function normalizeCodevalancheClientRunId(value: string): string {
  const runId = typeof value === "string" ? value.trim() : "";
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new CodevalancheClientRuntimeError("run_id_invalid", "The Codevalanche run id is invalid.");
  }
  return runId;
}

function readArrayField(response: unknown, field: "runs" | "events"): unknown[] {
  if (Array.isArray(response)) return response;
  if (typeof response !== "object" || response === null || Array.isArray(response)) {
    throw new CodevalancheClientRuntimeError("response_invalid", `Codevalanche client response did not contain ${field}.`);
  }
  const value = (response as Record<string, unknown>)[field];
  if (!Array.isArray(value)) {
    throw new CodevalancheClientRuntimeError("response_invalid", `Codevalanche client response did not contain ${field}.`);
  }
  return value;
}

function requireOperation<T>(operation: T | undefined, name: string): T {
  if (!operation) {
    throw new CodevalancheClientRuntimeError(
      "operation_unsupported",
      `Codevalanche client transport does not support ${name}.`,
    );
  }
  return operation;
}

/** Validate both clients' Stop targets without wrapping the transport or erasing its receipt type. */
export function prepareCodevalancheClientRunCancel<Args extends unknown[], Result>(
  runIdInput: string,
  cancelRun: ((...args: Args) => Promise<Result>) | undefined,
) {
  const runId = normalizeCodevalancheClientRunId(runIdInput);
  const operation = requireOperation(cancelRun, "run.cancel");
  return { runId, operation };
}

export function createCodevalancheClientRuntime(transport: CodevalancheClientRuntimeTransport) {
  return Object.freeze({
    async listRuns(): Promise<CodevalancheClientRunListResult> {
      const operation = requireOperation(transport.listRuns, "runs.list");
      const response = await operation();
      return { runs: readArrayField(response, "runs"), response };
    },

    async readRunEvents(runIdInput: string): Promise<CodevalancheClientRunEventsResult> {
      const runId = normalizeCodevalancheClientRunId(runIdInput);
      const operation = requireOperation(transport.readRunEvents, "run.events");
      const response = await operation(runId);
      return { events: readArrayField(response, "events"), response };
    },

    async cancelRun(runIdInput: string, reason?: string): Promise<unknown> {
      const { runId, operation } = prepareCodevalancheClientRunCancel(runIdInput, transport.cancelRun);
      return operation(runId, reason);
    },

    async recoverRun(
      runIdInput: string,
      decision: CodevalancheClientRecoveryDecision,
    ): Promise<unknown> {
      const runId = normalizeCodevalancheClientRunId(runIdInput);
      const operation = requireOperation(transport.recoverRun, "run.recover");
      return operation(runId, decision);
    },
  });
}

