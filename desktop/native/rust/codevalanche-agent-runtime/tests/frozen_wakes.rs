//! Replays tests/fixtures/fn3-agent-runtime/wake-scheduler-node.json: every wake-up and monitor the
//! removed TypeScript scheduler was put through, step by step, on a clock the test moves by hand.
use codevalanche_agent_runtime::wakes::{
    scheduler::{iso, parse_ms, Binding, Limits, Live, Outcome, Scheduler, WakePorts},
    tools::{self, Features, MonitorEnd, TurnInput},
};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::{Mutex, MutexGuard},
};
#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;
use frozen::Frozen;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/wake-scheduler-node.json")).unwrap()
}
fn list(value: &Value) -> &Vec<Value> {
    value.as_array().unwrap()
}
fn text(value: &Value) -> String {
    value.as_str().unwrap().to_owned()
}
fn object(value: &Value) -> &Map<String, Value> {
    value.as_object().unwrap()
}
const ENVELOPE: &str = "0000000000000000";

/// The computer of one scenario: its clock, files, programs, disk and conversations.
struct World {
    now: i64,
    files: BTreeMap<String, String>,
    alive: BTreeSet<i64>,
    outcomes: VecDeque<Outcome>,
    live: Live,
    features: Features,
    saved: Vec<Value>,
    ids: BTreeMap<String, usize>,
    deliveries: Vec<Value>,
    persisted: Value,
}
struct Desk(Mutex<World>);
impl Desk {
    fn world(&self) -> MutexGuard<'_, World> {
        self.0.lock().unwrap()
    }
}
impl WakePorts for Desk {
    fn now(&self) -> i64 {
        self.world().now
    }
    fn load(&self) -> Result<Vec<Value>, ()> {
        Ok(self.world().saved.clone())
    }
    fn persist(&self, entries: &[Value]) -> Result<(), ()> {
        let mut world = self.world();
        world.saved = entries.to_vec();
        world.persisted = json!(entries);
        Ok(())
    }
    fn deliver(&self, entry: &Value, text: &str, reason: &str) -> Outcome {
        let mut world = self.world();
        world.deliveries.push(json!({"id": entry["id"], "reason": reason, "text": text}));
        world.outcomes.pop_front().unwrap_or(Outcome::Delivered)
    }
    fn is_live(&self, _: &Value) -> Live {
        self.world().live
    }
    fn stat_size(&self, path: &str) -> Option<u64> {
        self.world().files.get(path).map(|text| text.len() as u64)
    }
    fn read_range(&self, path: &str, start: u64, end: u64) -> Option<Vec<u8>> {
        self.world().files.get(path).map(|text| text.as_bytes()[start as usize..end as usize].to_vec())
    }
    fn process_alive(&self, pid: i64) -> bool {
        self.world().alive.contains(&pid)
    }
    fn resolve_path(&self, root: &str, file: &str) -> Option<String> {
        let path = if file.starts_with('/') { file.to_owned() } else { format!("{root}/{file}") };
        path.starts_with(&format!("{root}/")).then_some(path)
    }
    fn features(&self) -> Features {
        self.world().features
    }
    fn new_id(&self, prefix: &str) -> String {
        let mut world = self.world();
        let next = world.ids.entry(prefix.to_owned()).or_default();
        *next += 1;
        format!("{prefix}_{next}")
    }
    fn envelope_id(&self) -> String {
        ENVELOPE.into()
    }
}

fn binding(value: &Value) -> Binding {
    let of = |key: &str| text(&value[key]);
    Binding { owner_key: of("ownerKey"), workspace_id: of("workspaceId"), workspace_root: of("workspaceRoot"), conversation_id: of("conversationId") }
}
/// The clock goes to each due time in turn, as the desktop's ticker follows `next_due`.
fn advance(scheduler: &mut Scheduler, desk: &Desk, ms: i64) {
    let end = desk.now() + ms;
    loop {
        scheduler.tick(desk);
        let Some(due) = scheduler.next_due().filter(|due| *due <= end) else { break };
        assert!(due > desk.now(), "a due timer did not run");
        desk.world().now = due;
    }
    desk.world().now = end;
}
/// Two facts saved since the recording, so that a restart loses no line: the lines read but not sent
/// yet, and how many deliveries were made. Everything else in an entry is compared whole.
fn recorded_facts(mut entries: Value) -> Value {
    for monitor in entries.as_array_mut().into_iter().flatten().filter_map(|entry| entry.get_mut("monitor")) {
        let monitor = monitor.as_object_mut().unwrap();
        monitor.remove("undelivered");
        monitor.remove("sent");
    }
    entries
}

#[test]
fn every_frozen_wake_up_and_monitor_goes_the_same() {
    let fixture = fixture();
    let mut out = Frozen::default();
    for scenario in list(&fixture["scenarios"]) {
        let desk = Desk(Mutex::new(World {
            now: parse_ms(&fixture["start"]),
            files: BTreeMap::new(),
            alive: BTreeSet::new(),
            outcomes: VecDeque::new(),
            live: Live::Live,
            features: Features { wake_tool: true, process_monitor: true },
            saved: vec![],
            ids: BTreeMap::new(),
            deliveries: vec![],
            persisted: Value::Null,
        }));
        let mut scheduler = Scheduler::new(Limits::default());
        for (index, step) in list(&scenario["steps"]).iter().enumerate() {
            {
                let mut world = desk.world();
                world.deliveries.clear();
                world.persisted = Value::Null;
            }
            let owner = binding(step.get("binding").unwrap_or(&fixture["binding"]));
            let template = &fixture["template"];
            let path = || text(&step["path"]);
            let mut result = None;
            match step["op"].as_str().unwrap() {
                "schedule" => result = Some(scheduler.schedule_timer(&desk, &owner, template, object(&step["args"]))),
                "monitor" => result = Some(scheduler.start_monitor(&desk, &owner, template, object(&step["args"]))),
                "list" => result = Some(scheduler.list(&desk, &owner)),
                "cancel" => result = Some(scheduler.cancel(&desk, &owner, step.get("id"))),
                "cancelConversation" => {
                    result = Some(json!(scheduler.cancel_conversation(&desk, step["workspaceId"].as_str().unwrap(), step["conversationId"].as_str().unwrap())))
                }
                "advance" => advance(&mut scheduler, &desk, step["ms"].as_i64().unwrap()),
                "restart" => {
                    scheduler.stop();
                    desk.world().now += step["skipMs"].as_i64().unwrap();
                    scheduler = Scheduler::new(Limits::default());
                }
                "outcomes" => {
                    desk.world().outcomes = list(&step["values"])
                        .iter()
                        .map(|one| match one.as_str().unwrap() {
                            "delivered" => Outcome::Delivered,
                            "gone" => Outcome::Gone,
                            "retry" => Outcome::Retry,
                            other => panic!("{other}"),
                        })
                        .collect()
                }
                "live" => {
                    desk.world().live = match step["value"].as_str().unwrap() {
                        "live" => Live::Live,
                        "gone" => Live::Gone,
                        "unknown" => Live::Unknown,
                        other => panic!("{other}"),
                    }
                }
                "features" => desk.world().features = Features { wake_tool: step["wakeTool"] == true, process_monitor: step["processMonitor"] == true },
                "write" => desk.world().files.entry(path()).or_default().push_str(step["text"].as_str().unwrap()),
                "truncate" => {
                    desk.world().files.insert(path(), text(&step["text"]));
                }
                "spawn" => {
                    desk.world().alive.insert(step["pid"].as_i64().unwrap());
                }
                "kill" => {
                    desk.world().alive.remove(&step["pid"].as_i64().unwrap());
                }
                other => panic!("{other}"),
            }
            let name = format!("{} {index} {}", scenario["name"].as_str().unwrap(), step["op"].as_str().unwrap());
            let world = desk.world();
            out.row(&format!("{name}: answer"), &step["result"], &result.unwrap_or(Value::Null));
            out.row(&format!("{name}: clock"), &step["now"], &json!(iso(world.now)));
            out.row(&format!("{name}: sent"), &step["deliveries"], &json!(world.deliveries));
            out.row(&format!("{name}: saved"), &step["persisted"], &recorded_facts(world.persisted.clone()));
            drop(world);
            out.row(&format!("{name}: held"), &step["entries"], &recorded_facts(json!(scheduler.entries())));
        }
    }
    out.same();
}

#[test]
fn every_frozen_wake_text_and_tool_answer_is_the_same() {
    let fixture = fixture();
    let mut out = Frozen::default();
    for case in list(&fixture["turns"]) {
        let input = &case["input"];
        let of = |key: &str| input[key].as_str().unwrap_or_default();
        let count = |key: &str| input[key].as_u64().unwrap_or(0) as usize;
        let lines: Vec<String> = input["lines"].as_array().into_iter().flatten().map(text).collect();
        let turn = match of("reason") {
            reason @ ("timer" | "catch_up") => TurnInput::Timer {
                catch_up: reason == "catch_up",
                wake_id: of("wakeId"),
                note: of("note"),
                scheduled_at: of("scheduledAtIso"),
                due_at: of("dueAtIso"),
                fired_at: of("firedAtIso"),
            },
            reason => TurnInput::Monitor {
                exit: reason == "monitor_exit",
                wake_id: of("wakeId"),
                note: of("note"),
                target: of("target"),
                filter: input["filter"].as_str(),
                lines: &lines,
                omitted: count("omittedLines"),
                unjudged: count("unjudgedLines"),
                fired_at: of("firedAtIso"),
                ended: input["ended"].as_str().map(|ended| match ended {
                    "process_exited" => MonitorEnd::ProcessExited,
                    "expired" => MonitorEnd::Expired,
                    "restarted" => MonitorEnd::Restarted,
                    other => panic!("{other}"),
                }),
            },
        };
        out.row(&format!("text {input}"), &case["text"], &json!(tools::turn_text(&turn, ENVELOPE)));
    }
    for case in list(&fixture["checks"]) {
        let call = &case["call"];
        let of = |key: &str| call[key].as_str().unwrap_or("given");
        let native = tools::check(of("tool"), object(&call["arguments"]), false, of("runId"), of("workspaceRoot"), call["abort"] == true);
        out.row(&format!("check {call}"), &case["thrown"], &json!(native.err()));
    }
    for case in list(&fixture["projections"]) {
        out.row("mcp", &case["mcp"], &tools::mcp_result(&case["result"]));
        out.row("codex", &case["codex"], &tools::codex_result(&case["result"]));
    }
    // `wake` and `monitor`: which of the two the remote switch turns off.
    for case in list(&fixture["definitions"]["features"]) {
        let native = Features::read(|name| if name == "wakeTool" { case["wake"] == true } else { case["monitor"] == true });
        out.row(&case.to_string(), &case["state"], &json!({"wakeTool": native.wake_tool, "processMonitor": native.process_monitor}));
    }
    // What the agent reads about the four tools, and the argument names the check above lets through.
    for offered in list(&fixture["definitions"]["mcp"]) {
        let name = offered["name"].as_str().unwrap();
        let native = codevalanche_claude_permission_bridge::definition("wake", name);
        out.row(&format!("offer {name}"), offered, &native.unwrap_or(Value::Null));
        let allowed = tools::TOOLS.iter().find(|(tool, _)| *tool == name).map(|(_, keys)| json!(keys));
        let keys: Vec<&String> = object(&offered["inputSchema"]["properties"]).keys().collect();
        out.row(&format!("arguments {name}"), &json!(keys), &allowed.unwrap_or(Value::Null));
    }
    out.same();
}
