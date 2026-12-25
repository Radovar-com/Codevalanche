use codevalanche_agent_runtime::{
    peers::turn::WAKE_ACTOR,
    workspace::{
        ports::{ClaimRecoveryEvidence, QueueAdmissionGuard, QueueRunOwner, QueueRunStatus, Scope},
        queue,
    },
};
use codevalanche_projects::{registry, ProjectsContext, ProjectsResult};
use serde_json::{json, Value};

struct Guard;
impl QueueAdmissionGuard for Guard {}

enum Selection {
    Same,
    Missing,
    Restricted,
    ChangedModel,
    Held,
    HeldRestricted,
}
impl QueueRunOwner for Selection {
    fn admission_guard<'a>(&'a self, _: &Scope<'_>) -> ProjectsResult<Box<dyn QueueAdmissionGuard + 'a>> {
        Ok(Box::new(Guard))
    }
    fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> {
        Ok(false)
    }
    fn run_status(&self, _: &Scope<'_>, _: &str, _: &str) -> ProjectsResult<QueueRunStatus> {
        Ok(QueueRunStatus::Failed)
    }
    fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
        Ok(ClaimRecoveryEvidence::Unknown)
    }
    fn verify_start_binding(&self, _: &Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
        Ok(true)
    }
    fn wake(&self, _: &Scope<'_>) {}
    fn holds_automatic(&self, _: &Scope<'_>) -> bool {
        matches!(self, Self::Held | Self::HeldRestricted)
    }
    fn current_wake_template(&self, _: &Scope<'_>, saved: &Value) -> Option<Value> {
        let mut current = saved.clone();
        match self {
            Self::Missing => return None,
            Self::Restricted | Self::HeldRestricted => current["nativePermission"] = permission("default"),
            Self::ChangedModel => {
                current["modelId"] = json!("opaque/second");
                current["modelChoice"]["modelId"] = current["modelId"].clone();
            }
            Self::Same | Self::Held => {}
        }
        Some(current)
    }
}

fn permission(level: &str) -> Value {
    json!({"contractId":"claude-code","value":level,"native":{"permissionMode":level}})
}

struct Queue {
    _temp: tempfile::TempDir,
    ctx: ProjectsContext,
    manifest: Value,
}
impl Queue {
    fn read(&self) -> Value {
        queue::read(&self.ctx, &self.manifest, "default").unwrap()
    }
    fn send(&self, mut intent: Value, selection: Selection, actor: &str) -> ProjectsResult<Value> {
        let before = self.read();
        intent["conversationId"] = json!("default");
        intent["expectedGeneration"] = before["queueGeneration"].clone();
        intent["expectedSequence"] = before["sequence"].clone();
        queue::apply_as(&self.ctx, &self.manifest, "default", &intent, &selection, actor)
    }
    fn apply(&self, intent: Value) -> Value {
        self.send(intent, Selection::Same, &self.ctx.owner_id).unwrap()["snapshot"].clone()
    }
    fn fail_claim(&self, id: &Value, run: &str) {
        for kind in ["start_claim", "release_claim"] {
            self.apply(json!({"kind":kind,"rowId":id,"claimantId":"studio","claimId":run,
                "serverRunId":run,"serverRunKind":"desktop_agent","idempotencyKey":format!("{kind}-{run}")}));
        }
        assert_eq!(self.read()["dispatchPauseReason"], "previous_failed");
    }
    fn waiting_timer() -> Self {
        let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
        let ctx = ProjectsContext {
            storage_root: temp.path().join("projects"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-29T00:00:00.000Z".into(),
            authorization: None,
        };
        std::fs::create_dir_all(&ctx.home_dir).unwrap();
        let manifest = registry::handle(&ctx, "POST", None, &Default::default(), &json!({"name":"Timer"})).unwrap()["workspace"].clone();
        let q = Self { _temp: temp, ctx, manifest };
        for (id, actor, key) in [("timer", WAKE_ACTOR, "wake:timer"), ("later", "local-user", "later")] {
            q.send(json!({"kind":"enqueue","idempotencyKey":key,"priority":"back","payload":{
                "id":id,"conversationId":"default","body":id,"createdAt":q.ctx.now,"attachments":[],
                "queuePayloadVersion":2,"nativePermission":permission("bypassPermissions"),
                "modelId":"opaque/first","reasoningEffort":null,"mode":"write",
                "modelChoice":{"connectionId":"conn","driverId":"anthropic-cli","modelId":"opaque/first","harnessId":"claude-code"}
            }}), Selection::Same, actor).unwrap();
        }
        q
    }
    fn failed_timer() -> Self {
        let q = Self::waiting_timer();
        let id = &q.read()["rows"][0]["rowId"];
        codevalanche_agent_runtime::workspace::queue_dispatch::prepare_dispatch(&q.read()["rows"][0]).unwrap();
        q.apply(claim(id, "first"));
        q.fail_claim(id, "first");
        assert_eq!(q.read()["previousFailure"], json!({"rowId":id,"body":"timer"}));
        q
    }
    fn retry(&self) -> Value {
        let before = self.read();
        let id = &before["previousFailure"]["rowId"];
        let intent = json!({"kind":"retry","rowId":id,"idempotencyKey":format!("retry-{}",id.as_str().unwrap())});
        let ready = self.apply(intent.clone());
        assert_eq!(self.apply(intent), ready);
        assert_eq!(ready["dispatchPaused"], false);
        assert_eq!(ready["rows"].as_array().unwrap().len(), 2);
        assert_eq!(ready["rows"][1], before["rows"][0]);
        assert_eq!(ready["rows"][0]["payload"]["body"], "timer");
        assert_ne!(ready["rows"][0]["rowId"], *id);
        assert!(!queue::automatic(&ready["rows"][0]));
        ready["rows"][0]["rowId"].clone()
    }
    fn refuses(&self, intent: Value, selection: Selection) {
        let before = self.read();
        let result = self.send(intent, selection, &self.ctx.owner_id);
        assert_eq!(result.unwrap_err().message, "head_not_claimable");
        assert_eq!(self.read(), before);
    }
}

fn claim(id: &Value, run: &str) -> Value {
    json!({"kind":"claim","idempotencyKey":format!("claim-{run}"),"rowId":id,"claimantId":"studio","claimId":run})
}

#[test]
fn an_explicit_send_of_a_held_timer_keeps_the_selection_check() {
    for kind in ["retry", "promote"] {
        let q = Queue::waiting_timer();
        let id = &q.read()["rows"][0]["rowId"];
        let intent = json!({"kind":kind,"rowId":id,"idempotencyKey":"send-now"});
        q.refuses(intent.clone(), Selection::HeldRestricted);
        let sent = q.send(intent, Selection::Held, &q.ctx.owner_id).unwrap();
        assert!(!queue::automatic(&sent["snapshot"]["rows"][0]));
        q.refuses(claim(id, "first"), Selection::Missing);
        let accepted = q.send(claim(id, "first"), Selection::Held, &q.ctx.owner_id).unwrap();
        assert_eq!(accepted["snapshot"]["claims"][0]["rowId"], *id);
    }
}

#[test]
fn retry_checks_the_failed_timer_before_replacing_it() {
    let q = Queue::failed_timer();
    let id = &q.read()["previousFailure"]["rowId"];
    for selection in [Selection::Restricted, Selection::ChangedModel, Selection::Missing] {
        q.refuses(json!({"kind":"retry","rowId":id,"idempotencyKey":"try-again"}), selection);
    }
    let later = &q.read()["rows"][0]["rowId"];
    let next = q.apply(json!({"kind":"promote","rowId":later,"idempotencyKey":"skip-timer"}));
    assert_eq!(next["rows"].as_array().unwrap().len(), 1);
    assert_eq!(next["rows"][0]["payload"]["body"], "later");
    assert!(next.get("previousFailure").is_none());
}

#[test]
fn retry_checks_again_when_claimed_even_after_a_second_failure() {
    let q = Queue::failed_timer();
    let id = q.retry();
    for selection in [Selection::Missing, Selection::Restricted, Selection::ChangedModel] {
        q.refuses(claim(&id, "second"), selection);
    }
    q.apply(claim(&id, "second"));
    q.fail_claim(&id, "second");
    let again = q.retry();
    q.refuses(claim(&again, "third"), Selection::Restricted);
    let ok = q.apply(claim(&again, "third"));
    assert_eq!(ok["claims"].as_array().unwrap().len(), 1);
    assert_eq!(ok["claims"][0]["rowId"], again);
    assert_eq!(ok["rows"][0]["payload"]["body"], "later");
}
