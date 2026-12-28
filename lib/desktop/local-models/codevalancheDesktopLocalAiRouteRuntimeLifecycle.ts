export type CodevalancheDesktopLocalAiRuntimeLifecycleAction =
  | "start_model"
  | "stop_model"
  | "recover_runtime"
  | "restart_engine"
  /**
   * RC-1 — adopt a newly activated inference runtime pack: replace the control
   * plane so its immutable child environment picks up the executable path, then
   * RE-READ the active pointer. Distinct from `restart_engine`, which never
   * stops anything and exists to recover a crashed engine.
   */
  | "refresh_inference_runtime"
