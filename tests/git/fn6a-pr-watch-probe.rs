// Scenario orchestration for the isolated probe only. No fixture-only methods
// or filesystem access are added to the production registry.
use super::*;
use std::cell::RefCell;
use std::rc::Rc;

struct Clock(Rc<RefCell<DateTime<Utc>>>);
impl WatchClock for Clock {
    fn now(&self) -> DateTime<Utc> {
        *self.0.borrow()
    }
}
struct Store {
    writes: Rc<RefCell<Vec<Value>>>,
    outcome: Rc<RefCell<WatchSaveOutcome>>,
}
impl WatchStore for Store {
    fn save(&mut self, entries: &[Value]) -> WatchSaveOutcome {
        self.writes
            .borrow_mut()
            .push(Value::Array(entries.to_vec()));
        self.outcome.borrow().clone()
    }
}
struct Resolver(Value);
impl WatchWorkspaceResolver for Resolver {
    fn resolve_workspace(&mut self, entry: &Value) -> Value {
        self.0
            .get(watch_key(entry))
            .cloned()
            .unwrap_or_else(|| json!({"kind":"unknown"}))
    }
}
pub fn run_fixture(input: &Value) -> Value {
    if input["operation"] == "store" {
        return store_fixture(input);
    }
    if input["operation"] != "scenario" {
        let operation = input["operation"].as_str().unwrap_or("");
        return dispatch_pure(operation, input);
    }
    let clock = Rc::new(RefCell::new(
        DateTime::parse_from_rfc3339(input["now"].as_str().unwrap_or("2026-09-25T08:00:00.000Z"))
            .unwrap()
            .with_timezone(&Utc),
    ));
    let writes = Rc::new(RefCell::new(Vec::new()));
    let outcome = Rc::new(RefCell::new(WatchSaveOutcome::Complete(true)));
    let store: Option<Box<dyn WatchStore>> = if input["persist"] == false {
        None
    } else {
        Some(Box::new(Store {
            writes: writes.clone(),
            outcome: outcome.clone(),
        }))
    };
    let mut registry = WatchRegistry::new(
        Box::new(Clock(clock.clone())),
        store,
        input["intervalMs"].as_i64().unwrap_or(1000),
        input["restoreStaggerMs"].as_i64().unwrap_or(2000),
    );
    let mut results = Vec::new();
    let mut merges = Vec::new();
    let mut tokens = BTreeMap::<String, (Option<TickToken>, Value)>::new();
    let mut merge_tokens = BTreeMap::<String, TickToken>::new();
    let mut restores = BTreeMap::<String, (RestoreSession, Option<RestoreToken>)>::new();
    for operation in input["operations"].as_array().unwrap() {
        if let Some(now) = operation["now"].as_str() {
            *clock.borrow_mut() = DateTime::parse_from_rfc3339(now)
                .unwrap()
                .with_timezone(&Utc);
        }
        *outcome.borrow_mut() = operation["persistId"]
            .as_u64()
            .map(WatchSaveOutcome::Pending)
            .unwrap_or(WatchSaveOutcome::Complete(
                operation["persistOutcome"] != false,
            ));
        let target = &operation["target"];
        let result = match text(&operation["action"]) {
            "restore" => registry.restore(
                operation["entries"].as_array().unwrap(),
                &mut Resolver(operation["resolutions"].clone()),
            ),
            "start" => registry.start(target),
            "stop" => registry.stop(target),
            "status" => registry.status(target),
            "list" => registry.list(text(&operation["workspaceId"])),
            "conversation" => registry.set_conversation(target, text(&operation["conversationId"])),
            "ack" => registry.acknowledge_fix(
                target,
                text(&operation["fixKey"]),
                operation["runId"].clone(),
            ),
            "dormant" => registry.dormant(),
            "persisted" => json!(registry.when_persisted()),
            "deferPersistence" => Value::Null,
            "completePersistence" => {
                registry.complete_persistence(
                    operation["id"].as_u64().unwrap(),
                    operation["outcome"] != false,
                );
                Value::Null
            }
            "dispose" => {
                registry.dispose();
                Value::Null
            }
            "beginTick" | "beginSettingsTick" => {
                tokens.insert(
                    text(&operation["id"]).to_owned(),
                    (registry.begin_tick(target), operation.clone()),
                );
                Value::Null
            }
            "beginRestore" => {
                let mut session = registry.begin_restore(operation["entries"].as_array().unwrap());
                let token = registry.next_restore(&mut session);
                restores.insert(text(&operation["id"]).to_owned(), (session, token));
                Value::Null
            }
            "completeRestore" => {
                let (mut session, token) = restores.remove(text(&operation["id"])).unwrap();
                if let Some(token) = token {
                    registry.complete_restore(&mut session, token, operation["resolution"].clone());
                }
                while let Some(token) = registry.next_restore(&mut session) {
                    registry.complete_restore(&mut session, token, json!({"kind":"unknown"}));
                }
                registry.finish_restore(session)
            }
            "completeMerge" => {
                let token = merge_tokens.remove(text(&operation["id"])).unwrap();
                let result = if let Some(error) = operation["mergeError"].as_str() {
                    Err(WatchError::new("merge_failed", error))
                } else {
                    Ok(())
                };
                registry.complete_merge(&token, result)
            }
            "tick" | "completeTick" | "completeSettingsTick" | "beginMerge" => {
                let (token, original) = if operation["action"] == "completeTick"
                    || operation["action"] == "completeSettingsTick"
                {
                    tokens.remove(text(&operation["id"])).unwrap()
                } else {
                    (registry.begin_tick(target), operation.clone())
                };
                if let Some(token) = token {
                    let read = if operation["readError"].is_object() {
                        Err(WatchError::new(
                            text(&operation["readError"]["code"]),
                            text(&operation["readError"]["message"]),
                        ))
                    } else if original["settingsError"].is_object() {
                        Err(WatchError::new(
                            text(&original["settingsError"]["code"]),
                            text(&original["settingsError"]["message"]),
                        ))
                    } else if operation["action"] == "completeSettingsTick" {
                        Ok((original["detail"].clone(), operation["settings"].clone()))
                    } else {
                        Ok((operation["detail"].clone(), original["settings"].clone()))
                    };
                    let completed = registry.complete_read(&token, read);
                    if let Some(request) = completed.merge_request {
                        merges.push(request);
                        if operation["action"] == "beginMerge" {
                            merge_tokens.insert(text(&operation["id"]).to_owned(), token);
                            results.push(Value::Null);
                            continue;
                        }
                        let merged = if let Some(error) = operation["mergeError"].as_str() {
                            Err(WatchError::new("merge_failed", error))
                        } else {
                            Ok(())
                        };
                        registry.complete_merge(&token, merged)
                    } else {
                        completed.status
                    }
                } else {
                    registry.status(&original["target"])
                }
            }
            unknown => panic!("unknown watch fixture operation: {unknown}"),
        };
        results.push(result);
    }
    json!({"results":results,"writes":writes.borrow().clone(),"merges":merges,"dormant":registry.dormant()})
}

fn store_fixture(input: &Value) -> Value {
    use super::persistence::{WatchWriteQueue, WriteRequest};
    let file_path = text(&input["filePath"]);
    let mut queue = WatchWriteQueue::new(file_path.to_owned());
    let mut batches = BTreeMap::new();
    let mut gate = None;
    let mut writing = BTreeMap::<u64, WriteRequest>::new();
    let mut results = Vec::new();
    let mut writes = Vec::new();
    let mut logs = Vec::new();
    for operation in input["operations"].as_array().unwrap() {
        let id = operation["id"].as_u64().unwrap_or(0);
        let result = match text(&operation["action"]) {
            "save" => {
                batches.insert(
                    id,
                    queue.save(
                        operation["entries"].as_array().unwrap(),
                        text(&input["now"]),
                    ),
                );
                Value::Null
            }
            "gate" => {
                gate = Some(id);
                Value::Null
            }
            "waitWrite" => {
                let request = queue.begin_write().expect("a queued document");
                writes.push(json!({"filePath":request.file_path,"text":request.text}));
                writing.insert(gate.take().expect("a write gate"), request);
                Value::Null
            }
            "releaseWrite" => {
                let request = writing.remove(&id).unwrap();
                if let Some(log) = queue.complete_write(&request, operation["error"].as_str()) {
                    logs.push(log);
                }
                Value::Null
            }
            "flush" => {
                while let Some(request) = queue.begin_write() {
                    writes.push(json!({"filePath":request.file_path,"text":request.text}));
                    if let Some(log) = queue.complete_write(&request, None) {
                        logs.push(log);
                    }
                }
                json!(queue.outcome(batches[&id]))
            }
            "load" => {
                let read = if let Some(error) = operation["error"].as_str() {
                    Err(error)
                } else {
                    Ok(text(&operation["raw"]))
                };
                let (entries, log) = super::persistence::load(file_path, read);
                if let Some(log) = log {
                    logs.push(log);
                }
                json!(entries)
            }
            unknown => panic!("unknown store operation {unknown}"),
        };
        results.push(result);
    }
    json!({"results":results,"writes":writes,"logs":logs})
}
