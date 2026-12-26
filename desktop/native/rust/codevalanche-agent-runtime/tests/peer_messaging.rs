// Messaging between conversations replayed against Node's own code
// (`scripts/fn3/peer-messaging-oracle.mts`): links, the woken turn's words,
// the coordination ledger's reducers, the queue payload and the peer host
// over the oracle's scenario doubles.
use codevalanche_agent_runtime::{
    kernel,
    peers::{coordination, service, text, turn},
    workspace::queue,
};
use codevalanche_projects::fs::json_stringify;
use serde_json::{json, Value};
use std::{cell::RefCell, collections::VecDeque, sync::Arc};

const ENVELOPE: &str = "0000000000000000";

fn oracle() -> &'static Value {
    static ORACLE: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    ORACLE.get_or_init(|| serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/peer-messaging-node.json")).unwrap())
}
fn list(key: &str) -> &'static Vec<Value> {
    oracle()[key].as_array().unwrap()
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn same(left: &Value, right: &Value, what: &str) {
    assert_eq!(json_stringify(left, false), json_stringify(right, false), "{what}");
}

/// The oracle's scenario doubles (`peer-messaging-oracle.mts` part 3).
struct Doubles<'a> {
    scenario: &'a Value,
    inbox: RefCell<Vec<Value>>,
    transcript: RefCell<Vec<Value>>,
    wake_queue: RefCell<VecDeque<Value>>,
    wakes: RefCell<Vec<Value>>,
    publishes: RefCell<Vec<Value>>,
    inbox_reads: RefCell<Vec<Value>>,
    trace: RefCell<Vec<Value>>,
}
impl service::PeerPorts for &Doubles<'_> {
    fn run_state(&self, run_id: &str) -> Value {
        self.scenario["states"].get(run_id).cloned().unwrap_or_else(|| json!({"runId":run_id,"degradedEvents":[]}))
    }
    fn started_runs(&self) -> Vec<String> {
        self.scenario["states"].as_object().unwrap().keys().cloned().collect()
    }
    fn workspace_root(&self) -> Result<String, String> {
        match self.scenario["workspaceRoot"].as_str() {
            Some("throw") => Err("workspace_not_found".into()),
            Some(root) => Ok(root.into()),
            None => Ok("/fixture/peer".into()),
        }
    }
    fn conversations(&self) -> Result<Vec<coordination::Conversation>, String> {
        if let Some(code) = self.scenario["failures"]["conversations"].as_str() {
            return Err(code.into());
        }
        Ok(self.scenario["conversations"].as_array().unwrap().iter().map(|c| coordination::Conversation { id: s(&c["id"]).into(), title: s(&c["title"]).into() }).collect())
    }
    fn messages(&self, conversation_id: &str) -> Result<Vec<Value>, String> {
        Ok(self.transcript.borrow().iter().filter(|r| r["conversationId"] == conversation_id).cloned().collect())
    }
    fn inbox(&self) -> Result<Vec<Value>, String> {
        Ok(self.inbox.borrow().clone())
    }
    fn publish(&self, d: &coordination::Delivery) -> Result<(), String> {
        let mut record = json!({"workspaceId":d.workspace_id,"fromConversationId":d.from_conversation_id,"fromRunId":d.from_run_id,"modelId":d.model_id,
            "publicationId":d.publication_id,"nativeDelivery":d.native_delivery,"senderLine":d.sender_line,
            "messages":d.messages.iter().map(|m| json!({"toConversationId":m.to,"body":m.body})).collect::<Vec<_>>()});
        if let Some(driver) = &d.from_driver_run_id {
            record["fromDriverRunId"] = json!(driver);
        }
        self.publishes.borrow_mut().push(record);
        if let Some(code) = self.scenario["failures"]["publish"].as_str() {
            return Err(code.into());
        }
        if self.scenario["failures"]["skipPersist"] == true {
            return Ok(());
        }
        let draft = &d.messages[0];
        let id = coordination::entry_id(&d.workspace_id, &d.from_run_id, d.publication_id.as_ref(), 0, &d.from_conversation_id, &draft.to, &draft.body);
        let at = "2026-10-30T13:00:00.000Z";
        if !self.inbox.borrow().iter().any(|e| e["id"] == id.as_str()) {
            self.inbox.borrow_mut().push(json!({"id":id,"workspaceId":d.workspace_id,"fromConversationId":d.from_conversation_id,"toConversationId":draft.to,
                "fromRunId":d.from_run_id,"fromDriverRunId":null,"modelId":d.model_id,"body":draft.body,"createdAt":at,"deliveredAt":at,
                "runtimeDelivery":{"state":"pending","runId":null,"via":null,"updatedAt":at}}));
        }
        let row = format!("agent-coordination:{id}");
        if !self.transcript.borrow().iter().any(|r| r["id"] == row.as_str()) {
            self.transcript.borrow_mut().push(json!({"id":row,"conversationId":draft.to,"role":"assistant","body":draft.body,"createdAt":at}));
        }
        Ok(())
    }
    fn read_inbox(&self, conversation_id: &str, run_id: &str) -> Result<Value, String> {
        self.inbox_reads.borrow_mut().push(json!({"conversationId":conversation_id,"runId":run_id}));
        let addressed: Vec<Value> = self.inbox.borrow().iter().filter(|e| e["toConversationId"] == conversation_id).cloned().collect();
        let total = addressed.len();
        Ok(json!({"conversationId":conversation_id,"messages":addressed,"total":total}))
    }
    fn wake(&self, request: &service::WakeRequest) -> Result<service::WakeOutcome, String> {
        self.wakes.borrow_mut().push(json!({"workspaceId":request.workspace_id,"conversationId":request.conversation_id,"messageId":request.message_id,
            "template":request.template,"prompt":request.prompt}));
        let next = self.wake_queue.borrow_mut().pop_front().unwrap_or(json!({"state":"queued","recipientBusy":false,"recipientPaused":false}));
        if let Some(thrown) = next["throw"].as_str() {
            return Err(thrown.into());
        }
        Ok(match s(&next["state"]) {
            "queued" => service::WakeOutcome::Queued { recipient_busy: next["recipientBusy"] == true, recipient_paused: next["recipientPaused"] == true, recipient_held: next["recipientHeld"] == true },
            _ => service::WakeOutcome::NotQueued(s(&next["reason"]).into()),
        })
    }
    fn trace(&self, _run_id: &str, step: &str, details: Value) {
        self.trace.borrow_mut().push(json!({"step":step,"details":details}));
    }
    fn envelope_id(&self) -> String {
        ENVELOPE.into()
    }
}

mod real_queue {
    use super::*;
    use codevalanche_agent_runtime::workspace::ports::{self, ClaimRecoveryEvidence, QueueRunStatus, Scope};
    use codevalanche_projects::{registry, ProjectsContext, ProjectsResult};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    struct Owner {
        wakes: AtomicUsize,
        held: std::sync::atomic::AtomicBool,
    }
    struct Guard;
    impl ports::QueueAdmissionGuard for Guard {}
    impl ports::QueueRunOwner for Owner {
        fn admission_guard<'a>(&'a self, _: &Scope<'_>) -> ProjectsResult<Box<dyn ports::QueueAdmissionGuard + 'a>> {
            Ok(Box::new(Guard))
        }
        fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> {
            Ok(false)
        }
        fn run_status(&self, _: &Scope<'_>, _: &str, _: &str) -> ProjectsResult<QueueRunStatus> {
            Ok(QueueRunStatus::Unknown)
        }
        fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
            Ok(ClaimRecoveryEvidence::Unknown)
        }
        fn verify_start_binding(&self, _: &Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
            Ok(false)
        }
        fn wake(&self, _: &Scope<'_>) {
            self.wakes.fetch_add(1, Ordering::SeqCst);
        }
        fn holds_automatic(&self, _: &Scope<'_>) -> bool {
            self.held.load(Ordering::SeqCst)
        }
    }

    /// 23 Nov 2026 (Google's consumer terms, switch on): a message from
    /// another agent and a wake-up are not queued into a conversation whose
    /// selection is an Antigravity connection; nothing reaches its queue.
    #[test]
    fn nothing_is_queued_into_an_antigravity_conversation() {
        if !codevalanche_ai_connections::antigravity_policy::ANTIGRAVITY_CONSUMER_TOS_STRICT {
            return;
        }
        let base = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must locate owned test storage");
        let t = tempfile::tempdir_in(base).unwrap();
        let c = ProjectsContext {
            storage_root: t.path().join("projects"),
            profile_dir: t.path().join("profile"),
            home_dir: t.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-30T13:00:00.000Z".into(),
            authorization: None,
        };
        std::fs::create_dir_all(&c.home_dir).unwrap();
        std::fs::create_dir_all(&c.profile_dir).unwrap();
        let connection = "cvconn_00000000-0000-4000-8000-000000000001";
        let entry = json!({
            "schemaVersion":1,"requestId":"00000000-0000-4000-9000-000000000001","agentId":"dedicated:antigravity","label":"Antigravity",
            "registryRevision":null,"requestFingerprint":"a".repeat(64),"connectionId":connection,"revision":1,
            "enabledForNewRuns":true,"state":"initialized","detached":false,
            "launch":{"command":"/opt/agy","args":["acp"],"environment":{},"credentialConnectionId":null},
            "installation":null,
            "probe":{"protocolVersion":1,"agentInfo":{"name":"x","version":"1"},"agentCapabilities":{"loadSession":true},"authMethods":[],"observedAt":1,"sessionCreated":true},
            "error":null
        });
        std::fs::write(c.profile_dir.join("acp-connections.json"), json!({"schemaVersion":1,"entries":[entry]}).to_string()).unwrap();
        let m = registry::handle(&c, "POST", None, &std::collections::BTreeMap::new(), &json!({"name":"Peer queue"})).unwrap()["workspace"].clone();
        let mut template = list("payloads")[0]["template"].clone();
        template["modelChoice"] = json!({"connectionId":connection,"driverId":"acp","harnessId":"acp","modelId":"gemini-4-neon"});
        let owner = Owner::default();
        let refused = turn::queue_peer_turn(&c, &m, &request("cacc_9", &template), &c.now, &owner).unwrap();
        assert_eq!(refused, service::WakeOutcome::NotQueued("antigravity_consumer_terms".into()));
        let payload = turn::payload(&template, "wake_1", "cwc_b", "Wake up", &c.now);
        let wake = turn::enqueue(&c, &m, "cwc_b", &payload, "wake:1", turn::WAKE_ACTOR, &owner).unwrap();
        assert_eq!(wake, turn::Enqueued::Refused("antigravity_consumer_terms".into()));
        assert_eq!(owner.wakes.load(Ordering::SeqCst), 0);
        assert!(queue::read(&c, &m, "cwc_b").unwrap()["rows"].as_array().is_none_or(|rows| rows.is_empty()));
    }

    fn request(message: &str, template: &Value) -> service::WakeRequest {
        service::WakeRequest { workspace_id: String::new(), conversation_id: "cwc_b".into(), message_id: message.into(), template: template.clone(), prompt: "Codevalanche: a message".into() }
    }

    /// `queueCodevalanchePeerMessageTurn` on the real prompt queue: one row
    /// at the back under the peer actor, the settle wake when the recipient
    /// is idle, the same message twice is one row, a stopped recipient holds
    /// it (paused), and a selection the queue refuses is not queued.
    #[test]
    fn peer_turn_enqueues_on_the_recipient_queue() {
        let base = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must locate owned test storage");
        let t = tempfile::tempdir_in(base).unwrap();
        let c = ProjectsContext {
            storage_root: t.path().join("projects"),
            profile_dir: t.path().join("profile"),
            home_dir: t.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-30T13:00:00.000Z".into(),
            authorization: None,
        };
        std::fs::create_dir_all(&c.home_dir).unwrap();
        let m = registry::handle(&c, "POST", None, &std::collections::BTreeMap::new(), &json!({"name":"Peer queue"})).unwrap()["workspace"].clone();
        let template = &list("payloads")[0]["template"];
        let owner = Owner::default();
        let first = turn::queue_peer_turn(&c, &m, &request("cacc_1", template), &c.now, &owner).unwrap();
        assert_eq!(first, service::WakeOutcome::Queued { recipient_busy: false, recipient_paused: false, recipient_held: false });
        assert_eq!(owner.wakes.load(Ordering::SeqCst), 1);
        // F04: the project is paused or the recipient stopped: the sender is told so.
        owner.held.store(true, Ordering::SeqCst);
        let held = turn::queue_peer_turn(&c, &m, &request("cacc_1", template), &c.now, &owner).unwrap();
        assert_eq!(held, service::WakeOutcome::Queued { recipient_busy: true, recipient_paused: false, recipient_held: true });
        owner.held.store(false, Ordering::SeqCst);
        let again = turn::queue_peer_turn(&c, &m, &request("cacc_1", template), &c.now, &owner).unwrap();
        assert_eq!(again, first);
        let snapshot = queue::read(&c, &m, "cwc_b").unwrap();
        let rows = snapshot["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["payload"]["id"], "peer_cacc_1");
        assert_eq!(rows[0]["payload"]["body"], "Codevalanche: a message");
        assert_eq!(rows[0]["payload"]["modelId"], template["modelId"]);
        let pause = json!({"kind":"pause","expectedGeneration":snapshot["queueGeneration"],"expectedSequence":snapshot["sequence"],"idempotencyKey":"pause-1"});
        queue::apply(&c, &m, "cwc_b", &pause, &owner).unwrap();
        let held = turn::queue_peer_turn(&c, &m, &request("cacc_2", template), &c.now, &owner).unwrap();
        assert_eq!(held, service::WakeOutcome::Queued { recipient_busy: true, recipient_paused: true, recipient_held: false });
        assert_eq!(queue::read(&c, &m, "cwc_b").unwrap()["rows"].as_array().unwrap().len(), 2);
        let refused = list("payloads").iter().find(|p| p["accepted"] == false).unwrap();
        let none = turn::queue_peer_turn(&c, &m, &request("cacc_3", &refused["template"]), &c.now, &owner).unwrap();
        assert_eq!(none, service::WakeOutcome::NotQueued("selection_unavailable".into()));

        // The coordination ledger under the incumbent lock: a delivery is
        // kept once, the inbox read acknowledges it in the same write, and the
        // file is the JS writer's pretty JSON.
        let workspace_id = s(&m["id"]).to_owned();
        let conversations = vec![
            coordination::Conversation { id: "cwc_a".into(), title: "Coordinator".into() },
            coordination::Conversation { id: "cwc_b".into(), title: "Fix the slider".into() },
        ];
        let delivery = coordination::Delivery {
            workspace_id: workspace_id.clone(),
            from_conversation_id: "cwc_a".into(),
            from_run_id: "run_a".into(),
            from_driver_run_id: None,
            model_id: "m".into(),
            messages: vec![coordination::Draft { to: "cwc_b".into(), body: "Use the new token.".into() }],
            publication_id: Some(json!("native-peer:run_a:call_1")),
            native_delivery: true,
            sender_line: true,
        };
        let delivered = coordination::deliver(&c, &m, &delivery, &conversations, &c.now).unwrap();
        coordination::deliver(&c, &m, &delivery, &conversations, "2026-10-30T13:00:05.000Z").unwrap();
        let stored = coordination::list(&c, &m).unwrap();
        assert_eq!(stored.len(), 1);
        same(&stored[0], &delivered[0], "stored once");
        let page = coordination::read_inbox(&c, &m, "cwc_b", "run_b", "2026-10-30T13:01:00.000Z").unwrap();
        assert_eq!(page["total"], 1);
        assert_eq!(page["messages"][0]["runtimeDelivery"], json!({"state":"accepted","runId":"run_b","via":"inbox","updatedAt":"2026-10-30T13:01:00.000Z"}));
        let file = walk(t.path()).into_iter().find(|p| p.ends_with(coordination::LEDGER)).expect("the coordination ledger file");
        let doc = coordination::document(Some(serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap()), &workspace_id);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), format!("{}\n", json_stringify(&doc, true)));
        assert_eq!(doc["messages"][0]["runtimeDelivery"]["state"], "accepted");
    }

    fn walk(root: &std::path::Path) -> Vec<std::path::PathBuf> {
        let mut out = Vec::new();
        for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                out.extend(walk(&path));
            } else {
                out.push(path);
            }
        }
        out
    }
}

/// An agent working on Automatic keeps its own choice for the turn its timer or another
/// agent's message starts; it had none, so the timer was refused and the message ran on
/// the sender's model.
#[test]
fn an_agent_on_automatic_can_be_woken_on_its_own_choice() {
    use codevalanche_agent_runtime::peers::{service::wake_template, turn};
    let choice = json!({"kind":"agent_default","connectionId":"conn","driverId":"anthropic-cli","harnessId":"claude-code"});
    let run = |input: Value| json!({"engine":{"source":"manual","modelChoice":choice},"toolCalls":[{"capabilityId":"external_agent.run","input":input}]});
    let template = wake_template(&run(json!({"modelChoice":choice,"mode":"write"}))).expect("a choice to wake it on");
    assert_eq!(template["modelChoice"], choice);
    let woken = turn::payload(&template, "wake_1", "conv-1", "Check the build", "2026-12-23T00:00:00.000Z");
    assert!(turn::accepted(woken).is_some(), "the queue takes it: {template}");
    assert!(wake_template(&run(json!({"mode":"write"}))).is_none(), "a run that names neither has nothing to wake on");
}
