import {
  CODEVALANCHE_MANAGED_ENGINE_NAME,
  resolveCodevalancheManagedLocalEnginePaths,
  resolveCodevalancheManagedLocalEnginePort,
} from "./codevalancheDesktopManagedLocalEngineConfig.ts"
import type {
  CodevalancheManagedEngineGlobal,
  CodevalancheManagedEngineState,
  CodevalancheManagedEngineStatus,
} from "../codevalancheDesktopManagedLocalEngineTypes.ts"

const managedEngineGlobal = globalThis as CodevalancheManagedEngineGlobal

export function getManagedEngineState(): CodevalancheManagedEngineState {
  if (!managedEngineGlobal.__codevalancheManagedLocalEngine) {
    managedEngineGlobal.__codevalancheManagedLocalEngine = {
      port: resolveCodevalancheManagedLocalEnginePort(),
      externalServerAvailable: false,
      startPromise: null,
      restartPromise: null,
      sidecar: null,
    }
  }
  return managedEngineGlobal.__codevalancheManagedLocalEngine
}

export function buildCodevalancheManagedLocalEngineStatus(error: string | null): CodevalancheManagedEngineStatus {
  const paths = resolveCodevalancheManagedLocalEnginePaths()
  const state = getManagedEngineState()
  const port = state.port || resolveCodevalancheManagedLocalEnginePort()
  return {
    available: state.externalServerAvailable && !error,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    engineName: CODEVALANCHE_MANAGED_ENGINE_NAME,
    engineVersion: "managed",
    paths,
    error,
  }
}
