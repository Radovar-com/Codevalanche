import { stripRustComments } from "./wire-constant-readers.mjs"
import { composedRouteFiles, linkComposedRoutes } from "./operation-inventory-composed.mjs"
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
    [ingress, "live_running_work::open("], [live, "fn delta_payload("], [live, "RunningWorkFrame::snapshot_sse("], [live, "RunningWorkFrame::delta_sse("],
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
  ["reads", get("events/detail"), ["event-detail"], [[client, "function getCodevalancheAgentRunEventDetail("], [browser, "eventDetailPath(gap.ref.runId)"]]],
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
    [missions, "missions.approvals_extras("],
    [src + "codevalancheStudioOwnerApprovalsModel.ts", "fetchOwnerApprovalPage(workspaceId, readable, signal)"],
    ["lib/generated/contracts/workspace-routes/owner-approvals.ts", "studioRequest<unknown>(codevalancheRoutePath(path, workspaceId)"],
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
export const pilotFiles = [...composedRouteFiles, ...entries.flatMap(row => row[3].map(([file]) => file)), ...supplemental.map(row => row[1]),
  ...extraStreams.map(row => row[1]), generatedClient]
function reference(read, file, marker) {
  const source = read(file)
  const index = source.indexOf(marker)
  need(index >= 0, "Review missing witness " + file + " -> " + marker)
  return { file, line: at(source, index), marker }
}

// Check executable branches in the dispatcher's own functions. Definition
// witnesses alone survive a swap of two same-signature handlers.
function actionDispatch(read) {
  const check = (ok, where) => need(ok, "Native action dispatch: " + where)
  const compact = text => text.replace(/(?:br|r)(#*)".*?"\1|"(?:\\.|[^"\\])*"|\s+/gsu,
    token => token.trim() ? (/^"[\w./-]*"$/u.test(token) ? token : '"..."') : "")
  const code = file => compact(stripRustComments(read(file)))
  const raw = read(service)
  const rust = compact(stripRustComments(raw))
  function body(name) {
    const parts = rust.split("fn" + name + "(")
    check(parts.length === 2, name)
    const source = parts[1], start = source.indexOf("{")
    check(start >= 0, name)
    let depth = 1
    for (let i = start + 1; i < source.length; i++) {
      if (source[i] === "{") depth++
      if (source[i] === "}" && --depth === 0) return source.slice(start + 1, i)
    }
    throw Error("Native action dispatch: incomplete " + name)
  }
  // A grouped Rust import is unordered. Keep the module and the exact names
  // together: this file also re-exports unrelated constants from action_routes.
  function imports(module, names) {
    return rust.split("usesuper::" + module + "::{").slice(1).some(group => {
      const members = /^(\w+(?:,\w+)*),?\};/u.exec(group)?.[1].split(",")
      return members?.length === names.length && names.every(name => members.includes(name))
    })
  }
  const route = code(runtime + "http/runs/action_routes.rs")
  check(route.includes("constfnkey(&self)->(&'staticstr,&'staticstr){(self.method,self.native)}") &&
    imports("action_routes", ["APPROVE", "CANCEL", "QUESTION"]) &&
    imports("cancel", ["cancel_answer", "cancel_press"]), "operation key and imports")
  const dispatch = body("dispatch")
  const parts = dispatch.split("letoperation=(method,route.definition.path);match(method,tail){")
  const before = parts[0]
  check(parts.length === 2 && before.startsWith("super::command_receipts::once(&self.runtime.command_receipts,ctx,request,||{") &&
    before.includes("letroute=routes::route_for(&request.path)?;") &&
    before.includes('letmethod=ifrequest.method=="HEAD"{"GET"}else{request.method.as_str()};') &&
    before.includes("ifletErr(error)=self.runtime.authorize_run(ctx,id){") &&
    !/approve|question|cancel/iu.test(before), "route or early bypass")
  // Each earlier exit must have a known purpose. Do not silently skip a
  // new early return just because the original action arms still exist.
  const preflight = before.replaceAll(
    /ifletSome\(response\)=self\.dispatch_\w+\(ctx,request,lease\)\{returnSome\(response\);\}/gu, "")
  // Only the two typed GET refusals may leave before the shared error arms.
  // Removing just these exact blocks keeps every other early exit accounted for.
  const readGuards = [
    'letstate_read=method=="GET"&&tail.is_empty();',
    "ifstate_read{returnOk(Some(state_contract::invalid_id()));}",
    "ifstate_read{returnOk(Some(state_contract::forbidden()));}",
  ]
  let shared = preflight
  for (const guard of readGuards) {
    check(shared.split(guard).length === 2, "state read preflight")
    shared = shared.replace(guard, "")
  }
  check(!shared.includes("state_read"), "shadowed state read guard")
  const exits = shared.match(/return\w*/gu) ?? []
  check(exits.join(",") === "returnNone,returnSome,returnSome,returnOk,returnOk,returnOk,returnErr",
    "early exit before the action match")
  const stop = compact('_ if operation == CANCEL.key() => match cancel_press(ctx, id, request) {')
  const arms = parts[1].split(stop)
  // Only the existing GET arms and the read-only recovery key may precede Stop.
  check(arms.length === 2 && arms[0].startsWith('("GET","")=>') &&
    arms[0].replaceAll(/\("GET","[\w/]*"\)=>|_ifoperation==super::recover::read::KEY=>/gu, "").indexOf("=>") < 0,
    "shadowed cancel or POST arm")
  check(arms[1].startsWith(compact([
    "Err(refusal) => Ok(Some(refusal)), Ok(press) => {",
    "let view_cursor = press.view_cursor.as_ref().map(|(epoch, seq)| (epoch.as_str(), *seq));",
    "let outcome = self.runtime.cancel_at_press(&press.context, id, &press.reason, press.pressed_at_ms, view_cursor,)?;",
    "cancel_answer(&press.context, id, outcome).map(Some) } },",
    '("POST", _) => self.post(ctx, id, tail, request, operation),',
  ].join(""))), "Stop press, owner, receipt or POST fallback")
  const postBody = body("post")
  check(postBody.startsWith(compact([
    'let fallback = matches!(tail, "effort" | "permission-mode" | "steer");',
    "let body = if fallback {match &request.body { BodyState::Json(value) => value.clone(), _ => json!({}), }}",
    'else if operation == APPROVE.key() || tail == "subagents" {',
    "match &request.body { BodyState::Json(value) => value.clone(), _ => Value::Null, }}",
    'else { let parsed = edge::object(&request.body, operation == QUESTION.key() || matches!(tail, "recover" | "run"),);',
    'if parsed["ok"] != true { return Ok(Some(reply(400, parsed["body"].clone(), false))); } parsed["body"].clone() };',
    "if operation == APPROVE.key() { return self.post_approve(ctx, id, &body); }",
    "if operation == QUESTION.key() { return self.post_question(ctx, id, &body); }",
  ].join(""))), "decision request or owner")
  const site = marker => {
    check(raw.split(marker).length === 2, "ambiguous or missing " + marker)
    return reference(read, service, marker)
  }
  return new Map([
    [post("approve"), [site("self.post_approve(")]],
    [post("question"), [site("self.post_question(")]],
    [post("cancel"), [site("match cancel_press("), site("self.runtime.cancel_at_press("), site("cancel_answer(&press.context,")]],
  ])
}

export function linkPilot(read, operations, withActions = true) {
  // Archived clients predating action projection have no generated dispatch to credit.
  const dispatch = withActions ? actionDispatch(read) : new Map()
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
    if (dispatch.has(id)) row.witnesses.push(...dispatch.get(id))
    row.explicitUi = true
    if (variants.some(v => v.endsWith("-sse"))) row.stream = variants.find(v => v.endsWith("-sse"))
  }
  linkComposedRoutes(read, operations)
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
