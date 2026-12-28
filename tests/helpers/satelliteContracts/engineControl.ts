/** Frozen reader: the product reads this output in Rust. Change it only with the wire itself. */
/** `ENGINE_NAME` of codevalanche-engine-control. */
const CODEVALANCHE_MANAGED_ENGINE_NAME = "node-llama-cpp"

type HealthyEngine = {
  readonly ok: true
  readonly engineName: string
  readonly pid: number
  readonly generation: number
  readonly processStartedAtMs: number
  readonly executable: string
  readonly executableIdentity: string
}

export function readCodevalancheManagedLocalEngineHealthDocument(
  health: unknown,
): HealthyEngine | null {
  if (!health || typeof health !== "object" || Array.isArray(health)) return null
  const record = health as Record<string, unknown>
  if (
    record.ok !== true ||
    record.engineName !== CODEVALANCHE_MANAGED_ENGINE_NAME ||
    !Number.isInteger(record.pid) ||
    (record.pid as number) <= 0 ||
    !Number.isInteger(record.generation) ||
    (record.generation as number) <= 0 ||
    !Number.isInteger(record.processStartedAtMs) ||
    (record.processStartedAtMs as number) <= 0 ||
    typeof record.executable !== "string" ||
    !record.executable.trim() ||
    typeof record.executableIdentity !== "string" ||
    !record.executableIdentity.trim()
  ) {
    return null
  }
  return {
    ok: true,
    engineName: record.engineName,
    pid: record.pid as number,
    generation: record.generation as number,
    processStartedAtMs: record.processStartedAtMs as number,
    executable: record.executable,
    executableIdentity: record.executableIdentity,
  }
}
