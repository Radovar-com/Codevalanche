//! Already-admitted desktop run requests over the shared native owner. Session
//! admission and stream transport remain with the ingress composition.
use super::controls::{permission_contract, steer_contract};
use super::{edge, query, reads, run_os};
use crate::{
    http::{response::AgentResponse, routes, AgentRequest, RequestLease},
    kernel::{RunStatus, WireProjection},
    runtime::NativeRuntime,
    workspace::BodyState,
    AgentContext, AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::sync::Arc;
use super::action_routes::{APPROVE, CANCEL, QUESTION};
pub(super) use super::action_routes::{RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED};

pub use super::listing::{RunningWorkFrame, RunningWorkObservation};

pub(super) mod input_contract;
pub(super) mod request_contract;
pub(super) mod state_contract;
pub(super) mod event_envelope;

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReadTarget {
    State,
    Events,
    Request,
}

/// One run, for its state and for a request to it.
pub(super) const RUN_PATH: &str = "/api/codevalanche-desktop/agent/runs/{runId}";
pub(super) const RUN_SCHEMA: &str = "RunBodySchema";
pub(super) const RECOVER_SCHEMA: &str = "RecoverBodySchema";

pub struct RunsService {
    pub runtime: Arc<NativeRuntime>,
    /// Where `GET /agent/running` reads a project's automation run ledger.
    pub automation_ledgers: Arc<dyn super::automation_origins::AutomationLedgerLocator>,
    /// The prompt-queue wakeup's ports; `None` leaves the tick route unanswered.
    pub queue_tick: Option<Arc<dyn crate::workspace::queue_tick::QueueTickPorts>>,
    /// The owners only the start route needs (`start.rs`); absent, the start
    /// declines whatever reaches them.
    pub start: Option<Arc<super::start::StartOwners>>,
    /// The routes an interrupted run's choice is carried through (`recover.rs`);
    /// absent, the run owner carries it itself.
    pub recovery: Option<Arc<dyn super::recover::RecoveryChoicePorts>>,
}
impl RunsService {
    pub fn new(runtime: Arc<NativeRuntime>) -> Self {
        Self {
            runtime,
            automation_ledgers: Arc::new(super::automation_origins::RegistryAutomationLedgers),
            queue_tick: None,
            start: None,
            recovery: None,
        }
    }
    /// Mounts the interrupted-run choice executor over these ports.
    pub fn with_recovery(mut self, ports: Arc<dyn super::recover::RecoveryChoicePorts>) -> Self {
        self.recovery = Some(ports);
        self
    }
    pub fn with_start(mut self, owners: Arc<super::start::StartOwners>) -> Self {
        self.start = Some(owners);
        self
    }
    pub fn with_automation_ledgers(
        mut self,
        locator: Arc<dyn super::automation_origins::AutomationLedgerLocator>,
    ) -> Self {
        self.automation_ledgers = locator;
        self
    }
    /// Mounts `POST /prompt-queue/tick` over these ports.
    pub fn with_queue_tick(mut self, ports: Arc<dyn crate::workspace::queue_tick::QueueTickPorts>) -> Self {
        self.queue_tick = Some(ports);
        self
    }
    /// The sidecar launch environment this service asks for: the prompt-queue
    /// switch, only while the wakeup is mounted here.
    pub fn sidecar_environment(&self) -> std::collections::BTreeMap<String, String> {
        let mut values = std::collections::BTreeMap::new();
        if self.queue_tick.is_some() {
            values.insert(crate::workspace::queue_tick::SIDECAR_READY_ENV.to_owned(), "1".to_owned());
        }
        values
    }
    /// A POST naming a command id (`command_receipts.rs`) runs once per id;
    /// every other request is dispatched as it always was. The routes are
    /// matched inside the receipt's closure, so Stop reaches `cancel_at_press`
    /// from here with no extra hop (disciplina-salturi-trimite-stop).
    pub fn dispatch(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        lease: &dyn RequestLease,
    ) -> Option<AgentResponse> {
        super::command_receipts::once(&self.runtime.command_receipts, ctx, request, || {
            if let Some(response) = self.dispatch_workspace_close(ctx, request, lease) {
                return Some(response);
            }
            if let Some(response) = self.dispatch_list(ctx, request, lease) {
                return Some(response);
            }
            if let Some(response) = self.dispatch_restart_intent(ctx, request, lease) {
                return Some(response);
            }
            if let Some(response) = self.dispatch_queued_steer(ctx, request, lease) {
                return Some(response);
            }
            if let Some(response) = self.dispatch_prompt_queue_tick(ctx, request, lease) {
                return Some(response);
            }
            if let Some(response) = self.dispatch_receipt(ctx, request, lease) {
                return Some(response);
            }
            let route = routes::route_for(&request.path)?;
            let raw_id = *route.params.get("runId")?;
            let decoded = query::decode_param(raw_id);
            let id = decoded.as_deref().unwrap_or("");
            let tail = route
                .definition
                .path
                .split_once("/[runId]")?
                .1
                .trim_start_matches('/');
            if matches!(tail, "events/stream" | "run/stream") {
                return None;
            }
            if request.method == "OPTIONS" {
                let mut response = empty(204);
                response.headers.insert(
                    "allow".into(),
                    route.definition.allowed_methods().join(", "),
                );
                return Some(response);
            }
            if route.definition.action(&request.method).is_none() {
                return Some(empty(405));
            }
            let method = if request.method == "HEAD" {
                "GET"
            } else {
                request.method.as_str()
            };
            let cache = matches!(tail, "" | "events" | "events/detail" | "steps");
            let state_read = method == "GET" && tail.is_empty();
            let result = (|| {
                lease.assert_current()?;
                if !query::read_id(id) {
                    if state_read {
                        return Ok(Some(state_contract::invalid_id()));
                    }
                    return Ok(Some(reply(
                        400,
                        json!({"ok":false,"error":RUN_ID_INVALID}),
                        cache,
                    )));
                }
                if matches!(tail, "effort" | "permission-mode" | "steer" | "subagents")
                    && self.runtime.store.head_sequence(id)? == 0
                {
                    // The subagents route names no run in its refusal.
                    let body = if tail == "subagents" {
                        json!({"ok":false,"error":"run_not_found"})
                    } else {
                        json!({"ok":false,"runId":id,"error":"run_not_found"})
                    };
                    return Ok(Some(reply(404, body, false)));
                }
                if let Err(error) = self.runtime.authorize_run(ctx, id) {
                    if error.status == 403
                        || error.status == 404
                        || matches!(
                            error.code.as_str(),
                            "codevalanche_agent_run_caller_required"
                                | "codevalanche_agent_run_workspace_root_mismatch"
                                | WORKSPACE_NOT_AUTHORIZED
                        )
                    {
                        if state_read {
                            return Ok(Some(state_contract::forbidden()));
                        }
                        return Ok(Some(reply(
                            403,
                            json!({"ok":false,"error":WORKSPACE_NOT_AUTHORIZED}),
                            cache,
                        )));
                    }
                    return Err(error);
                }
                let operation = (method, route.definition.path);
                match (method, tail) {
                    ("GET", "") => self.read_for(ctx, id, ReadTarget::State, &[], &ctx.now).map(Some),
                    ("GET", "events") => self
                        .read(ctx, id, true, &request.query_pairs, &ctx.now)
                        .map(Some),
                    ("GET", "events/detail") => {
                        let query = query::detail(&request.query_pairs);
                        if query["ok"] != true {
                            return Ok(Some(reads::detail_contract::query_refusal(&query)));
                        }
                        let events = self.runtime.store.read_run_for_wire(id)?;
                        let answer = reads::detail_wire_as::<AgentResponse>(
                            &ctx.request_id,
                            id,
                            &events,
                            query["seq"].as_u64().unwrap(),
                            query["offset"].as_u64().unwrap(),
                            query["journalLogId"].as_str(),
                        )?;
                        Ok(Some(answer))
                    }
                    _ if operation == super::recover::read::KEY => self.recovery_outcome(ctx, id),
                    ("GET", "steps") => {
                        crate::steps::route::respond(&self.runtime.store, id, &request.query_pairs).map(Some)
                    }
                    // P03 S7: Stop reaches its verdict from here. `cancel_press` reads
                    // the body and returns (or answers its refusal); the answer is
                    // framed after the press, as `post` did.
                    _ if operation == CANCEL.key() => match cancel_press(ctx, id, request) {
                        Err(refusal) => Ok(Some(refusal)),
                        Ok(press) => {
                            let view_cursor = press.view_cursor.as_ref().map(|(epoch, seq)| (epoch.as_str(), *seq));
                            let outcome = self.runtime.cancel_at_press(
                                &press.context,
                                id,
                                &press.reason,
                                press.pressed_at_ms,
                                view_cursor,
                            )?;
                            cancel_answer(&press.context, id, outcome).map(Some)
                        }
                    },
                    ("POST", _) => self.post(ctx, id, tail, request, operation),
                    // The remaining composed read projections are installed by their native
                    // modules; an absent module does not manufacture an empty successful read.
                    _ => Ok(None),
                }
            })();
            let mut response = match result {
                Ok(Some(response)) => response,
                Ok(None) => return None,
                Err(error) if state_read => state_contract::internal(&error.message),
                Err(error) => reply(500, json!({"ok":false,"error":error.message}), cache),
            };
            if request.method == "HEAD" {
                response.body.clear();
            }
            Some(response)
        })
    }
    fn read(
        &self,
        ctx: &AgentContext,
        id: &str,
        events_requested: bool,
        pairs: &query::Pairs,
        generated_at: &str,
    ) -> AgentResult<AgentResponse> {
        // Events and the historical POST get_state keep their own writers.
        let target = if events_requested { ReadTarget::Events } else { ReadTarget::Request };
        self.read_for(ctx, id, target, pairs, generated_at)
    }

    fn read_for(
        &self,
        ctx: &AgentContext,
        id: &str,
        target: ReadTarget,
        pairs: &query::Pairs,
        generated_at: &str,
    ) -> AgentResult<AgentResponse> {
        use event_envelope::{self as wire, Fragment, Head};
        let events_requested = target == ReadTarget::Events;
        let after = query::cursor(pairs);
        let projection = query::projection(pairs);
        let page = query::page(pairs);
        if events_requested {
            for (bad, code) in [
                (after == "invalid", reads::BAD_CURSOR),
                (projection == "invalid", "projection_invalid"),
                (page == "version_unsupported", wire::VERSION_ERROR),
                (page == "size_invalid", reads::BAD_SIZE),
                (
                    !page.is_null() && after.is_null(),
                    "page_requires_after_seq",
                ),
            ] {
                if bad {
                    return Ok(wire::refused(code));
                }
            }
        }
        let page_requested = events_requested && page.is_object();
        // The empty page of a reader already at the head that asked for the control.
        let mut page_at_head = None;
        if page_requested {
            let Some(size) = page["pageSize"].as_u64() else { return Ok(wire::refused(reads::BAD_SIZE)) };
            let Some(cursor) = after.as_u64() else { return Ok(wire::refused(reads::BAD_CURSOR)) };
            let size = size as usize;
            if let Some(window) = self.runtime.store.read_window_for_wire(id, cursor, size)? {
                let first = self
                    .runtime
                    .store
                    .read_window_for_wire(id, 0, 1)?
                    .and_then(|w| w.events.into_iter().next());
                let raw = reads::page_wire(
                    id,
                    &window.events,
                    window.head_sequence,
                    first.as_ref(),
                    cursor,
                    size,
                )?;
                let mut table = crate::projection_legacy_strings::StringTable::default();
                let built = table.decode(&raw)?;
                if built["ok"] != true {
                    return Ok(wire::failed(&ctx.request_id, id, built["error"].as_str().unwrap_or(reads::BAD_CURSOR)));
                }
                if built["page"]["complete"] == false {
                    let page_raw =
                        crate::projection_legacy_strings::encode(&built["page"], &table.snapshot());
                    return wire::success(&ctx.request_id, id, &self.runtime.store.runtime_truth()?,
                        Head::Partial, Fragment::Page(page_raw), None);
                }
                if projection == "control" && window.head_sequence == cursor && cursor > 0 {
                    page_at_head = Some((cursor, crate::projection_legacy_strings::encode(&built["page"], &table.snapshot())));
                }
            }
        }
        let (state, state_sequence) = match self.runtime.reconcile_at_sequence(ctx, id) {
            Ok(snapshot) => snapshot,
            Err(error) if target == ReadTarget::State => {
                return Ok(state_contract::failed(&ctx.request_id, id, &error.message));
            }
            Err(error) if events_requested => return Ok(wire::failed(&ctx.request_id, id, &error.message)),
            Err(error) => return Ok(api_error(200, ctx, id, error, true)),
        };
        // Nothing new for that reader: the state alone answers, the history is not
        // copied. An event committed since the page was read takes the path below.
        if let Some((head, page)) = page_at_head.filter(|(head, _)| state_sequence == Some(*head)) {
            let truth = self.runtime.store.runtime_truth()?;
            // A run's sequences are its event count, so the head is both.
            let control = reads::control(state.logic_view(), head as usize, head);
            return wire::success(&ctx.request_id, id, &truth, Head::Control(control),
                Fragment::Page(page), RunStatus::read(state.logic_view()));
        }
        let events = self.runtime.store.read_run_for_wire(id)?;
        let Some(head_sequence) = events.last().and_then(|event| event.value["seq"].as_u64()) else {
            if target == ReadTarget::State {
                return Ok(state_contract::failed(&ctx.request_id, id, state_contract::NOT_FOUND));
            }
            if events_requested {
                return Ok(wire::failed(&ctx.request_id, id, state_contract::NOT_FOUND));
            }
            let error = AgentError::new(409, state_contract::NOT_FOUND, state_contract::NOT_FOUND);
            return Ok(api_error(200, ctx, id, error, true));
        };
        // Only reuse the reconciled projection when it describes these exact events.
        let state = if state_sequence == Some(head_sequence) {
            state
        } else {
            crate::kernel::replay_wire_events(&events)?
        };
        let values: Vec<_> = events.iter().map(|e| e.value.clone()).collect();
        if events_requested && !after.is_null() {
            let Some(after) = after.as_u64() else { return Ok(wire::refused(reads::BAD_CURSOR)) };
            let truth = self.runtime.store.runtime_truth()?;
            let as_control = projection == "control" && head_sequence <= after;
            let (fragment, has_inline_head) = if page_requested {
                let Some(size) = page["pageSize"].as_u64() else { return Ok(wire::refused(reads::BAD_SIZE)) };
                let raw = reads::page_wire(
                    id,
                    &events,
                    head_sequence,
                    events.first(),
                    after,
                    size as usize,
                )?;
                let mut table = crate::projection_legacy_strings::StringTable::default();
                let built = table.decode(&raw)?;
                if built["ok"] != true {
                    return Ok(wire::failed(&ctx.request_id, id, built["error"].as_str().unwrap_or(reads::BAD_CURSOR)));
                }
                let fragment = Fragment::Page(crate::projection_legacy_strings::encode(&built["page"], &table.snapshot()));
                if built["page"]["complete"] == false {
                    return wire::success(&ctx.request_id, id, &truth, Head::Partial, fragment, None);
                }
                (fragment, built["page"].get("gap").is_none())
            } else {
                let selected = events
                    .iter()
                    .filter(|e| e.value["seq"].as_u64().is_some_and(|s| s > after))
                    .map(|e| reads::public_json(&e.json_stringify()))
                    .collect::<AgentResult<Vec<_>>>()?;
                (Fragment::Events(format!("[{}]", selected.join(","))), true)
            };
            let status = if has_inline_head { RunStatus::read(state.logic_view()) } else { None };
            let head = if as_control {
                Head::Control(reads::control(state.logic_view(), events.len(), head_sequence))
            } else {
                Head::State(&state)
            };
            return wire::success(&ctx.request_id, id, &truth, head, fragment, status);
        }
        let truth = self.runtime.store.runtime_truth()?;
        let bundle = run_os::bundle(state.logic_view(), &values, generated_at)?;
        if target == ReadTarget::State {
            let state = self.runtime.fill_kept_diff(ctx, state);
            return state_contract::success(&ctx.request_id, id, &truth, &bundle, &state);
        }
        if events_requested {
            let selected = events.iter()
                .map(|e| reads::public_json(&e.json_stringify()))
                .collect::<AgentResult<Vec<_>>>()?;
            return wire::success(&ctx.request_id, id, &truth, Head::Full(&state, &bundle),
                Fragment::Events(format!("[{}]", selected.join(","))), RunStatus::read(state.logic_view()));
        }
        let mut envelope = json!({"requestId":ctx.request_id,"ok":true,"runId":id,"runtimeTruth":truth});
        if !bundle.is_null() {
            envelope["codevalancheRun"] = bundle;
        }
        let state = self.runtime.fill_kept_diff(ctx, state);
        encoded(reads::READ_SUCCESS, envelope, Some(&state), &[], true)
    }
    fn post(
        &self,
        ctx: &AgentContext,
        id: &str,
        tail: &str,
        request: &AgentRequest,
        operation: (&str, &str),
    ) -> AgentResult<Option<AgentResponse>> {
        let fallback = matches!(tail, "effort" | "permission-mode" | "steer");
        let body = if fallback {
            match &request.body {
                BodyState::Json(value) => value.clone(),
                _ => json!({}),
            }
        } else if operation == APPROVE.key() || tail == "subagents" {
            match &request.body {
                BodyState::Json(value) => value.clone(),
                _ => Value::Null,
            }
        } else {
            let parsed = edge::object(
                &request.body,
                operation == QUESTION.key() || matches!(tail, "recover" | "run"),
            );
            if parsed["ok"] != true {
                return Ok(Some(reply(400, parsed["body"].clone(), false)));
            }
            parsed["body"].clone()
        };
        if operation == APPROVE.key() {
            return self.post_approve(ctx, id, &body);
        }
        if operation == QUESTION.key() {
            return self.post_question(ctx, id, &body);
        }
        if tail == "subagents" {
            return Ok(Some(self.subagents(&ctx.projects.profile_dir, id, &body)));
        }
        let (schema, error, extra, by_field) = match tail {
            "" => (request_contract::SCHEMA, edge::INVALID_REQUEST_BODY, None, vec![]),
            "input" => (
                input_contract::INPUT_SCHEMA,
                input_contract::INPUT_INVALID,
                None,
                vec![],
            ),
            "recover" => (RECOVER_SCHEMA, edge::INVALID_REQUEST_BODY, None, vec![]),
            "run" => (RUN_SCHEMA, edge::INVALID_REQUEST_BODY, None, vec![]),
            "effort" => ("EffortBodySchema", "effort_invalid", Some(id), vec![]),
            "permission-mode" => (
                permission_contract::SCHEMA,
                permission_contract::INVALID,
                Some(id),
                vec![],
            ),
            "steer" => (
                steer_contract::SCHEMA,
                steer_contract::MESSAGE_REQUIRED,
                Some(id),
                vec![
                    ("action", steer_contract::BAD_ACTION),
                    ("materials", steer_contract::UNSUPPORTED),
                    ("messageId", steer_contract::ID_REQUIRED),
                ],
            ),
            _ => return Ok(None),
        };
        let parsed = edge::schema(schema, &body, error, extra, &by_field);
        if parsed["ok"] != true {
            if tail == "effort" {
                return Ok(Some(super::controls::control_reply::invalid(id, &parsed["body"])));
            }
            return Ok(Some(reply(400, parsed["body"].clone(), false)));
        }
        let body = parsed["body"].clone();
        let mut context = ctx.clone();
        if !tail.is_empty() {
            if let Some(id) = body["id"].as_str().filter(|s| !s.is_empty()) {
                context.request_id = id.into();
            }
        }
        match tail {
            "" => {
                let errors = request_contract::missing_fields(&body);
                context.request_id = body["id"].as_str().unwrap_or("").into();
                if !errors.is_empty() {
                    let mut refusal = json!({"ok":false,"runId":id,"error":errors.join(",")});
                    if let Some(request_id) = body.get("id") {
                        refusal["requestId"] = request_id.clone();
                    }
                    return Ok(Some(reply(400, refusal, true)));
                }
                if body["payload"]["action"] == request_contract::GET_STATE {
                    return self
                        .read(
                            &context,
                            id,
                            false,
                            &[],
                            body["timestamp"].as_str().unwrap_or(""),
                        )
                        .map(Some);
                }
                let result = self.runtime.api_action(&context, id, &body["payload"]);
                Ok(Some(match result {
                    Ok(state) => encoded(
                        200,
                        json!({"requestId":context.request_id,"ok":true,"runId":id}),
                        Some(&state),
                        &[],
                        true,
                    )?,
                    Err(error) => api_error(400, &context, id, error, true),
                }))
            }
            "input" => {
                if body["toolInput"]
                    .as_object()
                    .is_some_and(|o| o.contains_key("providerOptions"))
                {
                    return Ok(Some(input_contract::retired()));
                }
                let result = self.runtime.request_tool(&context, id, &body);
                Ok(Some(match result {
                    Ok(state) => input_contract::accepted(&context.request_id, id, &state)?,
                    Err(error) => {
                        let status =
                            if error.code == "codevalanche_agent_run_workspace_root_mismatch" {
                                409
                            } else {
                                200
                            };
                        // LOT2 0001: a refused first input closes its run failed at once.
                        self.runtime.refuse_input(&context, id, &error.code);
                        input_contract::refused(status, &context.request_id, id, error)
                    }
                }))
            }
            "effort" | "permission-mode" => self.live_control(&context, id, tail, &body).map(Some),
            "steer" => self.steer(&context, id, &body).map(Some),
            "run" => self.run(&context, id, &body).map(Some),
            "recover" => self.recover(&context, id, &body).map(Some),
            _ => Ok(None),
        }
    }
}

use super::cancel::{cancel_answer, cancel_press};

pub(super) fn reply(status: u16, body: Value, cache: bool) -> AgentResponse {
    let mut response = AgentResponse::json(status, &body);
    if cache {
        response
            .headers
            .insert("cache-control".into(), "no-store, max-age=0".into());
    }
    response
}
fn empty(status: u16) -> AgentResponse {
    AgentResponse {
        status,
        headers: Default::default(),
        body: vec![],
    }
}
pub(super) fn api_error(
    status: u16,
    ctx: &AgentContext,
    id: &str,
    error: AgentError,
    cache: bool,
) -> AgentResponse {
    reply(
        status,
        json!({"requestId":ctx.request_id,"ok":false,"runId":id,"error":error.message}),
        cache,
    )
}

/// Attach the native verdict to a successful envelope with a canonical head.
pub(super) fn add_native_terminal_outcome(envelope: &mut Value, status: Option<RunStatus>) {
    if envelope["ok"] == true {
        if let Some(outcome) = status.and_then(RunStatus::terminal_outcome) {
            envelope["nativeTerminalOutcome"] = json!(outcome);
        }
    }
}

/// Exact state tails and encoded event fragments are inserted only after the
/// ordinary envelope is encoded with the same legacy string table.
pub(super) fn encoded(
    status: u16,
    mut envelope: Value,
    state: Option<&WireProjection>,
    fragments: &[(&str, String)],
    cache: bool,
) -> AgentResult<AgentResponse> {
    let original = codevalanche_projects::fs::json_stringify(&envelope, false);
    let mut values = vec![];
    if let Some(state) = state {
        values.push(("state", state.json_stringify()));
    }
    values.extend(fragments.iter().map(|(k, v)| (*k, v.clone())));
    let mut markers = vec![];
    for (index, (key, raw)) in values.iter().enumerate() {
        let mut n = 0;
        let marker = loop {
            let candidate = format!("__fn3_http_fragment_{index}_{n}__");
            if !original.contains(&candidate)
                && !values.iter().any(|(_, raw)| raw.contains(&candidate))
            {
                break candidate;
            }
            n += 1;
        };
        envelope[*key] = json!(marker);
        markers.push((marker, raw));
    }
    let mut raw = match state {
        Some(state) => crate::projection_legacy_strings::encode(&envelope, &state.shadows),
        None => codevalanche_projects::fs::json_stringify(&envelope, false),
    };
    for (marker, value) in markers {
        raw = raw.replacen(
            &codevalanche_projects::fs::json_stringify(&json!(marker), false),
            value,
            1,
        );
    }
    let mut response = AgentResponse {
        status,
        headers: std::collections::BTreeMap::from([(
            "content-type".into(),
            "application/json".into(),
        )]),
        body: reads::public_json(&raw)?.into_bytes(),
    };
    if cache {
        response
            .headers
            .insert("cache-control".into(), "no-store, max-age=0".into());
    }
    Ok(response)
}
