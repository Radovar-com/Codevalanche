import { agent, at, desktop, engine, engineRoutes, key, native, need, runs, runtime, shell, workspace } from "./operation-inventory-http.mjs"

const src = "app/studio/_components/"
const agentLib = "lib/agent/"
const client = agentLib + "codevalancheAgentProtocolClient.ts"
const stream = agentLib + "codevalancheAgentProtocolStreamClient.ts"
const remote = src + "codevalancheStudioRemotePcRuns.ts"
const human = src + "containers/agentChatHumanAnswerSend.ts"
const coordinator = src + "CodevalancheStudioCoordinatorAttention.tsx"
const phone = native + "codevalanche-phone-bridge/src/policy.rs"
const pc = native + "codevalanche-remote-pc/src/"
const browser = "lib/browser-remote/browserRemoteStreams.ts"
const models = "lib/desktop/local-models/codevalancheDesktopLocalAiEngineClient.ts"
const lifecycle = "lib/desktop/local-models/codevalancheDesktopLocalAiRuntimeLifecycleClient.ts"
const service = runtime + "http/runs/service.rs"
const control = runtime + "runtime/controls.rs"
const missions = shell + "native_route_extensions/missions.rs"
const ingress = shell + "native_route_extensions/agents.rs"
const attention = src + "codevalancheStudioProjectsAttentionStore.ts"
const feed = src + "useCodevalancheRunningWork.ts"
const live = shell + "native_route_extensions/agents_live_running_work.rs"
const questions = native + "codevalanche-agent-control/src/questions.rs"
const post = tail => key("POST", runs + tail)
const get = tail => key("GET", runs + tail)
const project = workspace + "projects"
export const generatedClient = "lib/generated/contracts/agent-actions/index.ts"

// A transport appears once, including all of its uses and payload variants.
// Evidence paths point into the pinned commit. Any moved witness requires
// re-review rather than silently dropping the operation from the inventory.
const entries = [
  ["actions", post("approve"), ["grant", "deny", "batch"], [
    [service, "edge::approval(&body)", "approve", "fn post_approve("], [runtime + "http/runs/edge.rs", "fn approval("],
    [control, "fn deliver_approval("], [client, "function approveCodevalancheAgentRun("],
    [client, "function rejectCodevalancheAgentRunApproval("], [human, "approveCodevalancheAgentRun"],
    [coordinator, "rejectCodevalancheAgentRunApproval"], [phone, 'run_path(p, "/approve")'],
    [pc + "commands.rs", "/companion/runs/{}/approvals/{}"],
  ]],
  ["actions", post("question"), ["answer", "elicitation"], [
    [service, 'if tail == "question"', "question", "fn post_question("], [control, "fn deliver_question("],
    [questions, "fn valid_definition("], [questions, "fn valid_answers("],
    [client, "function answerCodevalancheAgentUserQuestion("], [client, "function answerCodevalancheAgentElicitation("],
    [human, "answerCodevalancheAgentElicitation"], [coordinator, "answerCodevalancheAgentUserQuestion"],
    [phone, 'run_path(p, "/question")'], [pc + "commands.rs", "/companion/runs/{}/question"],
  ]],
  ["actions", post("cancel"), ["press", "receipt", "replay", "queuePause"], [
    [service, "fn cancel_press(", "cancel", "fn cancel_press("], [service, "fn cancel_answer(", "cancel", "fn cancel_answer("],
    [runtime + "runtime/cancellation.rs", "fn cancel_at_press("],
    [client, "function prepareCodevalancheAgentRunCancel("], [client, "function requestCodevalancheAgentRunCancel("],
    [src + "containers/agentChatStopRunActions.ts", "requestCodevalancheAgentRunCancel("],
    [src + "codevalancheHostLoadForceStop.ts", "requestCodevalancheAgentRunCancel("],
    [src + "containers/useAlternateModelContinuation.ts", "requestCodevalancheAgentRunCancel("],
    [agentLib + "codevalancheAgentStudioClient.ts", "prepareCodevalancheClientRunCancel("],
    [phone, 'run_path(p, "/cancel")'], [pc + "commands.rs", "/companion/runs/{}/cancel"],
  ]],
  ["agentStreams", key("POST", agent + "runs"), ["json", "send-sse"], [
    [runtime + "http/runs/send_stream.rs", 'protocol::frame("send_receipt"'], [ingress, "runs.observe_send_stream("], [ingress, 'body.get("send")'], [ingress, 'eq_ignore_ascii_case("text/event-stream")'],
    [client, 'accept: "text/event-stream"'], [stream, "getReader()"],
  ]],
  ["agentStreams", get("events/stream"), ["observation-sse"], [
    [ingress, "runs.dispatch_observation("], [stream, 'agentMessageRoutes["runs.observe"]'],
  ]],
  ["agentStreams", post("run/stream"), ["execution-sse"], [
    [ingress, 'ends_with("/[runId]/run/stream")'], [stream, 'agentMessageRoutes["runs.execute.stream"]'],
  ]],
  ["agentStreams", key("GET", agent + "live/stream"), ["running-work-sse", "snapshot", "delta"], [
    [ingress, "live_running_work::open("], [live, "fn delta_payload("], [live, '"kind":"snapshot"'],
    [stream, "codevalancheAgentLiveRunningWorkRequests.GET()"], [feed, "await observeCodevalancheAgentRunningWorkStream("],
    [agentLib + "codevalancheAgentRunningWork.ts", "projection.pendingUserQuestion"],
    [src + "codevalancheStudioDecisionsModel.ts", "projection.pendingUserQuestion"],
  ]],
  ["reads", key("GET", agent + "running"), ["running-fallback"], [[feed, 'agentMessageRoutes["runs.running"]']]],
  ["reads", key("GET", agent + "runs"), ["history"], [[client, 'agentMessageRoutes["runs.list"]']]],
  ["reads", key("GET", agent + "runs/:param"), ["run-projection"], [
    [src + "runningWorkBackgroundNotices.ts", 'agentMessageRoutes["runs.read"]'],
    [src + "ReviewObservationEvidence.tsx", 'agentMessageRoutes["runs.read"]'],
  ]],
  ["webRemote", post("run"), ["buffered-execution"], [
    [browser, 'agentMessageRoutes["runs.execute"]'], [browser, 'frame("final_response"'],
  ]],
  ["reads", get("events"), ["events", "cursor", "page", "browser-poll", "mirror-stream"], [
    [browser, 'agentMessageRoutes["runs.events"]'], [browser, 'frame("observe_end"'],
    [phone, '"run-stream", Stream, "GET"'], [phone, 'run_path(p, "/events")'], [pc + "live.rs", "/mirror/runs/{}/events?"],
    [stream, 'agentMessageRoutes["runs.events"]'], [client, "function getCodevalancheAgentRunEventsPage("]]],
  ["reads", get("events/detail"), ["event-detail"], [[client, "function getCodevalancheAgentRunEventDetail("], [browser, "/events/detail" + '"']]],
  ["projects", key("GET", project), ["attention-discovery", "owner-questions"], [
    [missions, 'q.get("attentionDiscovery")'], [src + "useCodevalancheStudioProjectsAttention.ts", "attentionDiscovery:"],
  ]],
  ["projects", key("GET", project + "/attention"), ["attention-view"], [
    [missions, "views::attention_from_rows(&project, &agents, &message, &requests)"],
    [missions, "p.attention_rows(&project, agent)"],
    [shell + "native_composition/missions.rs", "views::attention_rows(events, state, root, redact,"],
    [shell + "native_composition/missions.rs", "&codevalanche_agent_runtime::http::runs::known_approval_scope"],
    [attention, "descriptor.readUrl"],
    ["lib/projects/codevalancheProjectsAttentionView.ts", "ProjectsAttentionRequestViewSchema"],
  ]],
  ["projects", key("GET", project + "/attention/stream"), ["revision-sse"], [
    [missions, "impl ExtensionStream for AttentionStream"], [attention, "descriptor.streamUrl"],
  ]],
  ["projects", key("GET", project + "/approvals"), ["open-actions", "owner-questions"], [
    [missions, "missions.approvals_extras("], [src + "codevalancheStudioOwnerApprovalsModel.ts", "/projects/approvals" + '"'],
  ]],
  ["projects", key("POST", project), ["answer_owner_question", "external_action_settle", "check_approve", "check_decline", "stop_project_command"], [
    [missions, '"answer_owner_question" =>'], [missions, '"external_action_settle"'], [missions, '"check_approve"'], [missions, '"stop_project_command"'],
    [src + "CodevalancheStudioSidebarDecisions.tsx", 'action: "answer_owner_question"'],
    [src + "CodevalancheStudioSidebarDecisions.tsx", 'action: "external_action_settle"'],
    [src + "CodevalancheStudioSidebarDecisions.tsx", 'action: "check_approve"'],
    [src + "ProjectCommands.tsx", 'action: "stop_project_command"'],
  ]],
  ...[["answer_approval", "answerApproval"], ["answer_question", "answerQuestion"], ["stop", "stop"], ["follow_run", "followRun"]].map(([tail, action]) =>
    ["remote", "tauri:remote_pcs_" + tail, ["remotePcs." + action], [
      [shell + "host_bridge.rs", "remote_pcs_" + tail + " =>"],
      [shell + "commands/remote_pcs.rs", '"remotePcs.' + action + '"'],
      [shell + "desktop-host-bridge.js", "'remote_pcs_" + tail + "'"],
      [shell + "commands/authorities/remote_pcs.rs", '"remotePcs.' + action + '" =>'],
      ["lib/desktop/codevalancheRemotePcs.ts", "api." + action + "("],
      [remote, "deps.client." + action + "("],
    ]]),
]

export const supplemental = [
  [key("POST", project + "/owner-cards/:param/retry"), src + "codevalancheStudioWakeGaveUpCardModel.ts", "/retry" + String.fromCharCode(96)],
  ...["continue", "end-run"].map(tail => [key("POST", desktop + "session-recovery/" + tail),
    src + "containers/useCodevalancheSessionRecovery.ts", "RECOVERY_ENDPOINT}/" + tail]),
  [key("GET", engineRoutes.status), lifecycle, engineRoutes.status],
  [key("GET", "/generation-progress"), "lib/desktop/codexCliLocalGenerationProgress.ts", "/generation-progress?runId="],
  [key("GET", engineRoutes.health), "lib/desktop/local-models/codevalancheDesktopManagedLocalEngineEndpointTrust.ts", "}" + engineRoutes.health + String.fromCharCode(96)],
  [key("POST", engineRoutes.chat), "lib/desktop/local-models/codevalancheDesktopLocalAiInvocation.ts", "}" + engineRoutes.chat + String.fromCharCode(96)],
  [key("POST", engineRoutes.action), lifecycle, `codevalancheRoutePath("${engineRoutes.action}", input.action)`],
  [key("POST", "/shutdown"), lifecycle, '"/shutdown"'],
  ...[["POST", engineRoutes.pull], ["POST", engineRoutes.pullControl], ["GET", "/v1/models"], ["GET", engineRoutes.tags], ["DELETE", engineRoutes.delete]]
    .map(([method, path]) => [key(method, path), models, "}" + path + String.fromCharCode(96)]),
]
const extraStreams = [
  [key("POST", engineRoutes.chat), engine, "fn handle_chat(", "model-chat-stream"],
  [key("POST", engineRoutes.pull), engine, "fn handle_pull(", "model-pull-stream"],
  [key("GET", workspace + "android-device"), shell + "native_route_android_device.rs", "EventStream::start(", "device-stream"],
  [key("PATCH", desktop + "providers/acp/connections"), shell + "native_route_extensions/acp_connections.rs", 'Some("application/x-ndjson")', "authentication-ndjson"],
]
export const pilotFiles = [...entries.flatMap(row => row[3].map(([file]) => file)), ...supplemental.map(row => row[1]),
  ...extraStreams.map(row => row[1]), generatedClient]
function reference(read, file, marker) {
  const source = read(file)
  const index = source.indexOf(marker)
  need(index >= 0, "Review missing witness " + file + " -> " + marker)
  return { file, line: at(source, index), marker }
}

export function linkPilot(read, operations) {
  const groups = {}, seen = new Set()
  for (const [group, id, variants, witnesses] of entries) {
    const row = need(operations.get(id), "Missing operation " + id)
    need(!seen.has(id), "Repeated pilot identity " + id)
    seen.add(id)
    ;(groups[group] ??= []).push(id)
    if (group === "remote") need(row.signature && !row.private, "Missing Studio signature for " + id)
    row.pilot = group
    row.variants = variants
    row.witnesses = witnesses.map(([file, marker, owner, moved]) => owner && !read(file).includes(marker)
      ? reference(read, runtime + "http/runs/" + owner + ".rs", moved) : reference(read, file, marker))
    row.explicitUi = true
    if (variants.some(v => v.endsWith("-sse"))) row.stream = variants.find(v => v.endsWith("-sse"))
  }
  for (const [id, file, marker] of supplemental) {
    const row = need(operations.get(id), "Missing composed URL " + id)
    row.witnesses = [reference(read, file, marker)]
    row.explicitUi = true
  }
  for (const [id, file, marker, name] of extraStreams) {
    const row = need(operations.get(id), "Missing alternate stream " + id)
    row.stream = name
    row.witnesses = [...(row.witnesses ?? []), reference(read, file, marker)]
  }
  return groups
}
