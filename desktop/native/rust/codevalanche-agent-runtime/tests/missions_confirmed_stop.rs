//! Native Stop and the real Missions ledger and views, without the project poll.
#[path = "../../../../src-tauri/src/native_composition/missions_confirmed_stop.rs"]
mod binding;
#[allow(dead_code)]
#[path = "support/run_runtime.rs"]
mod fixture;

use codevalanche_agent_runtime::{
    http::{response::AgentResponse, runs::service::RunsService, AgentRequest, RequestLease},
    workspace::BodyState,
    AgentContext, AgentResult,
};
use codevalanche_missions::{
    turns::{TurnEnd, TurnOrigin},
    views, AgentState, Missions, MissionsResult, MissionsStore, NewAgent, Observation, Ports,
    Project, RunStart,
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};

const WORKSPACE: &str = "workspace_fixture";
const CONVERSATION: &str = "conversation_fixture";
const AGENT: &str = "worker_fixture";

#[derive(Default)]
struct ProjectsSignal(AtomicUsize);
impl Ports for ProjectsSignal {
    fn now_ms(&self) -> i64 {
        1_798_000_000_000
    }
    fn create_conversation(&self, _: &Project, _: &str, _: &str) -> MissionsResult<String> {
        unreachable!()
    }
    fn create_worktree(&self, _: &Project, _: &str) -> MissionsResult<String> {
        unreachable!()
    }
    fn start_run(&self, _: &Project, _: &RunStart) -> MissionsResult<String> {
        unreachable!("no project poll or launch")
    }
    fn observe(&self, _: &str) -> Option<Observation> {
        None
    }
    fn steer(&self, _: &str, _: &str) -> bool {
        unreachable!()
    }
    fn cancel(&self, _: &str) {
        unreachable!("the run is already stopped")
    }
    fn post(&self, _: &Project, _: &str, _: &str) -> MissionsResult<()> {
        Ok(())
    }
    fn append_memory(&self, _: &Project, _: &str, _: &str) -> MissionsResult<String> {
        Ok(String::new())
    }
    fn changed(&self, _: &Project) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

fn cancel(service: &RunsService, ctx: &AgentContext, run: &str, pressed_at: &str) -> AgentResponse {
    let request = AgentRequest {
        method: "POST".into(),
        path: format!("/api/codevalanche-desktop/agent/runs/{run}/cancel"),
        query: Default::default(),
        query_pairs: vec![],
        headers: Default::default(),
        body: BodyState::Json(json!({"reason":"user","pressedAt":pressed_at})),
        cancelled: Arc::new(AtomicBool::new(false)),
    };
    service.dispatch(ctx, &request, &Lease).unwrap()
}

fn view(missions: &Missions) -> (Value, Value) {
    let project = missions.store.project(WORKSPACE).unwrap().unwrap();
    let agents = missions.store.agents(WORKSPACE).unwrap();
    (
        views::overview(&project, &agents, false),
        views::attention(&project, &agents, &|_| None, &|_| None),
    )
}

#[test]
fn confirmed_native_stop_projects_the_exact_task_without_waiting_for_a_poll() {
    for (status, origin) in [
        (AgentState::Working, TurnOrigin::Coordinator),
        (AgentState::Idle, TurnOrigin::Owner),
    ] {
        let (temp, runtime, ctx, run, _) =
            fixture::execution_fixture(Arc::new(fixture::CompletedActor), false);
        let service = RunsService::new(runtime.clone());
        let (db, _) = codevalanche_store::Store::open(
            temp.path().join("missions.sqlite"),
            Default::default(),
        )
        .unwrap();
        let signal = Arc::new(ProjectsSignal::default());
        let missions = Missions::new(MissionsStore::new(Arc::new(db)), signal.clone());
        missions.set_launch_on_poll(true);
        missions
            .open_coordinator(
                WORKSPACE,
                &ctx.projects.tenant_id,
                &ctx.projects.owner_id,
                "coordinator",
            )
            .unwrap();
        missions
            .store
            .insert_agents(vec![NewAgent {
                agent_id: AGENT.into(),
                workspace_id: WORKSPACE.into(),
                conversation_id: CONVERSATION.into(),
                title: "Synthetic worker".into(),
                instructions: "Fixture instructions".into(),
                state: status,
                worktree_path: None,
            }])
            .unwrap();
        missions
            .on_agent_turn_started(WORKSPACE, CONVERSATION, &run, origin, None)
            .unwrap();
        let current = run.clone();
        missions
            .store
            .update_agent(AGENT, None, move |agent| {
                agent.run_id = Some(current);
                Ok(())
            })
            .unwrap();
        let before = view(&missions);
        let signals_before = signal.0.load(Ordering::SeqCst);

        let refused = cancel(&service, &ctx, &run, "2026-10-28T00:00:00.000Z");
        let body: Value = serde_json::from_slice(&refused.body).unwrap();
        assert_eq!(
            body["error"], "stop_target_started_after_press",
            "refused: {body}"
        );
        binding::apply(
            &missions,
            &runtime,
            &ctx,
            &run,
            &refused,
            |_| unreachable!(),
        )
        .unwrap();
        assert_eq!(view(&missions), before);
        assert_eq!(signal.0.load(Ordering::SeqCst), signals_before);

        let confirmed = cancel(&service, &ctx, &run, &ctx.now);
        let body: Value = serde_json::from_slice(&confirmed.body).unwrap();
        assert_eq!(body["state"]["status"], "cancelled", "Stop: {body}");
        assert_eq!(body["stoppedRunId"], run);
        assert!(runtime
            .stop_facts(&ctx, &run)
            .unwrap()
            .confirmed_seq
            .is_some());
        binding::apply(
            &missions,
            &runtime,
            &ctx,
            "run_wrong_scope",
            &confirmed,
            |_| unreachable!(),
        )
        .unwrap();
        assert_eq!(view(&missions), before);

        if origin == TurnOrigin::Coordinator {
            // The real watch has already put the terminal verdict in the
            // ledger, but no tick has updated the active agent yet.
            missions
                .on_agent_turn_finished(
                    WORKSPACE,
                    CONVERSATION,
                    &run,
                    TurnEnd::Stopped,
                    "",
                    None,
                    None,
                    None,
                    json!({}),
                )
                .unwrap();
            assert_eq!(
                view(&missions),
                before,
                "watch closure alone cannot replace the Working card"
            );
        }

        binding::apply(&missions, &runtime, &ctx, &run, &confirmed, |_| {
            String::new()
        })
        .unwrap();
        let after = view(&missions);
        assert_eq!(
            after.0["tasks"][0]["state"], "stopped",
            "{status:?} must settle without the poll"
        );
        assert_eq!(after.0["tasks"][0]["nativeWorking"], false);
        assert!(
            after.1["registryRevision"].as_u64().unwrap()
                > before.1["registryRevision"].as_u64().unwrap()
        );
        // A turn of the owner's own is told once more: its card showed the agent at work.
        let told = signals_before + if origin == TurnOrigin::Owner { 2 } else { 1 };
        assert_eq!(signal.0.load(Ordering::SeqCst), told);
        assert_eq!(
            missions.store.turn_of_run(&run).unwrap().unwrap().end,
            Some(TurnEnd::Stopped)
        );
        binding::apply(&missions, &runtime, &ctx, &run, &confirmed, |_| {
            String::new()
        })
        .unwrap();
        assert_eq!(
            view(&missions),
            after,
            "the same confirmation does not advance the revision again"
        );
        assert_eq!(signal.0.load(Ordering::SeqCst), told);

        let next = "run_newer_same_conversation";
        let next_run = runtime.admit_owner(&ctx, &json!({"action":"start_run","serverRunId":next,"admissionKey":"next-owner-run",
            "workspace":{"id":WORKSPACE,"rootRef":format!("local:{}", temp.path().display()),"conversationId":CONVERSATION},
            "acceptedPrompt":"The next prompt", "send":{"voiceTurn":false,"capabilityId":"external_agent.run","providerId":"external-agent",
            "toolInput":{"prompt":"The next prompt","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}}})).unwrap();
        assert_eq!(next_run.run_id, next);
        binding::apply(&missions, &runtime, &ctx, &run, &confirmed, |_| {
            unreachable!("new run already admitted")
        })
        .unwrap();
        missions
            .on_agent_turn_started(WORKSPACE, CONVERSATION, next, TurnOrigin::Owner, None)
            .unwrap();
        missions
            .store
            .update_agent(AGENT, None, |agent| {
                agent.state = AgentState::Working;
                Ok(())
            })
            .unwrap();
        let next_view = view(&missions);
        assert_eq!(next_view.0["tasks"][0]["state"], "working");
        let no_change = signal.0.load(Ordering::SeqCst);
        let late_refused = cancel(&service, &ctx, &run, &ctx.now);
        let body: Value = serde_json::from_slice(&late_refused.body).unwrap();
        assert_eq!(body["ok"], false);
        binding::apply(
            &missions,
            &runtime,
            &ctx,
            &run,
            &late_refused,
            |_| unreachable!(),
        )
        .unwrap();
        binding::apply(
            &missions,
            &runtime,
            &ctx,
            &run,
            &confirmed,
            |_| unreachable!(),
        )
        .unwrap();
        assert_eq!(view(&missions), next_view);
        assert_eq!(signal.0.load(Ordering::SeqCst), no_change);
        assert_eq!(
            runtime.state(&ctx, next).unwrap().try_value().unwrap()["status"],
            "running"
        );
    }
}
