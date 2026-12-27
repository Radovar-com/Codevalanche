import { generateConnectionStatus } from "./connection-status-projection.mjs"

generateConnectionStatus({
  owner: "login", view: "FlowView", member: "flow", codes: "connection_login",
  words: { harness: "HARNESSES", state: "STATES", error: "ERRORS" },
  name: "ConnectionLoginStatus", file: "connection-login-status",
})
