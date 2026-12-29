import { generateConnectionStatus } from "./connection-status-projection.mjs"

generateConnectionStatus({
  owner: "setup", view: "Setup", member: "setup", codes: "native_setup",
  words: { source: "SOURCES", state: "STATES", observation: "OBSERVATIONS", execution: "EXECUTIONS", repair: "REPAIRS", error: "ERRORS" },
  name: "NativeSetupStatus", file: "native-setup-status",
})
