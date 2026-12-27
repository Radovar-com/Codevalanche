import { API_PREFIX } from "./workspace-routes-gen.mjs"
// Inputs are produced by the serial native export. Never derive receipt
// properties by interpreting a Rust macro invocation as JavaScript data.
export const projectedReplies = [
  "promptQueue.tick",
  "promptQueue.intent",
  "promptQueue.read",
  "runs.events",
  "runs.start",
  "runs.read",
  "workspaces.close", "runs.recoveryState", "runs.steer", "runs.events.detail",
  "admissions.receipt", "chatAttachments.read", "runs.running", "runs.input",
  "live.stream", "runs.execute.stream",
  "runs.observe", "runs.execute", "runs.list", "chatAttachments.upload",
]

export const replyFile = id => "contracts/agent-replies/" + id + ".json"

function hasReply(id, { policy, response, sse }) {
  if (id === "live.stream") {
    return sse && Object.keys(sse).length === 2 && ["snapshot", "delta"].every(name =>
      sse[name]?.type === "object" && sse[name].properties?.kind?.const === name &&
      sse[name].required?.includes("kind") && sse[name].additionalProperties === false)
  }
  if (id === "runs.execute.stream") {
    return sse && Object.keys(sse).length === 6 &&
      sse.agent_event?.$type === "CodevalancheAgentEvent" &&
      sse.projects_action?.$type === "CodevalancheProjectsActionChange" &&
      sse.heartbeat?.$type === "CodevalancheAgentRunStreamHeartbeat" &&
      sse.lagged?.$type === "CodevalancheAgentLagged" &&
      sse.final_response?.$type === "CodevalancheAgentApiResponse" &&
      sse.error?.type === "object" && sse.error.properties?.message?.type === "string" &&
      sse.error.required?.includes("message")
  }
  if (id === "runs.running" || id === "runs.events") return response?.type === "object" && !!policy.response?.envelope
  if (id === "runs.observe") return sse?.observe_end && policy.response?.refused
  if (["promptQueue.intent", "promptQueue.tick", "runs.list", "chatAttachments.read", "chatAttachments.upload"].includes(id)) return policy.response
  if (id === "runs.execute" || id === "runs.input") return response?.$type === "CodevalancheAgentApiResponse"
  return response?.type === "object"
}

export function readNativeReply(read, id) {
  const operation = JSON.parse(read(replyFile(id)))
  if (!projectedReplies.includes(id) || !["POST", "GET"].includes(operation?.method) ||
      !operation.path?.startsWith(API_PREFIX) || !operation.action || !operation.policy?.errors?.length ||
      !operation.policy.limits || !operation.policy.deadlines ||
      !hasReply(id, operation)) {
    throw Error("Invalid native reply projection " + id)
  }
  return operation
}

export function projectReplies(messages) {
  const projections = new Map()
  for (const id of projectedReplies) {
    const { policy, ...wire } = messages[id] ?? {}
    if (id === "runs.recoveryState") {
      if (!wire.path?.includes("[runId]")) throw Error("Missing native recovery route")
      wire.path = wire.path.replace("[runId]", "{runId}")
    }
    const value = { ...wire, policy }
    readNativeReply(() => JSON.stringify(value), id)
    projections.set(replyFile(id), value)
  }
  return projections
}
