#![cfg(unix)] // The recording was made with `/` paths; the shipped code joins paths as the machine does.
//! The recorded answers of the removed TypeScript Android pane, asked again from the shipped route,
//! service, runtime and quit door, over a machine that is not there: what it was asked is compared
//! too, call by call.
#[path = "support/frozen_machine.rs"]
mod machine;
#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;
use codevalanche_device_preview::android::{
    deps::{Cancel, Env},
    route::{self, EventStream, Read, Request},
    service::{Service, ServiceConfig},
    shutdown,
};
use frozen::Frozen;
use machine::{write_sdk, Machine};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

const LIMIT: Duration = Duration::from_secs(10);
/// Since then the pane writes the two device files itself, so nothing asks for Java any more. This
/// start was refused for want of it; now it runs, and leaves its two ports in the device's environment.
const NO_JAVA: &[(&str, &str)] = &[
    ("lifecycle 5 answer", "a start without Java runs: the device files are written by the pane"),
    ("lifecycle 5 calls", "the start without Java goes on to the emulator"),
    ("lifecycle 6 calls", "the acceleration check inherits the ports of the start before it"),
];

/// Without the calls that made the device with Java, and with the calls made side by side in one order.
fn asked(calls: &[Value], all_sides: bool) -> Vec<Value> {
    let mut calls: Vec<Value> = calls
        .iter()
        .filter(|call| call["c"] != "java" && !call["exe"].as_str().is_some_and(|exe| exe.ends_with("/bin/java")))
        .cloned()
        .collect();
    for call in &mut calls {
        if let Some(env) = call.get_mut("env").and_then(Value::as_object_mut) {
            env.remove("JAVA_HOME");
        }
    }
    let side = |call: &Value| all_sides || call["par"] == true;
    for part in calls.chunk_by_mut(|a, b| side(a) && side(b)) {
        part.sort_by_cached_key(Value::to_string);
    }
    calls
}

/// Two facts were added to a status after the recording; the recorded machine has neither.
fn without_new_facts(body: &str) -> String {
    body.replace(",\"agentSeq\":0", "").replace(",\"mobileProject\":false", "")
}

struct Pane {
    service: Arc<Service>,
    machine: Arc<Machine>,
}
impl Pane {
    fn ask(&self, step: &Value) -> (u16, String) {
        if step["kind"] == "shutdown" {
            let auth = &step["script"]["auth"];
            let auth = if auth["ok"] == false { Err(auth["status"].as_u64().unwrap() as u16) } else { Ok(()) };
            let headers = step["headers"].as_object().unwrap();
            let browser = ["origin", "referer", "cookie"].iter().any(|name| headers.contains_key(*name));
            let done = shutdown::answer(auth, browser, self.service.has_devices(), &|| {
                self.service.stop_all();
                Ok(())
            });
            return (done.status, done.body);
        }
        let signal = Cancel::new();
        let query = step["query"].as_str().unwrap_or("?conversationId=c1");
        let body = self.machine.real(step["bodyText"].as_str().unwrap_or(""));
        let request = Request {
            workspace_id: if step["ghost"] == true { "ghost" } else { "ws-a" },
            query: Some(query.trim_start_matches('?')),
            tenant_id: "tenant-1",
            user_id: "user-1",
            body: body.as_bytes(),
            signal: &signal,
        };
        if step["stream"] == true {
            let mut stream = EventStream::start(&self.service, &request).unwrap_or_else(|answer| panic!("no stream: {}", answer.body));
            let mut text = String::new();
            loop {
                match stream.read(LIMIT) {
                    Read::Data(chunk) => text.push_str(std::str::from_utf8(&chunk).unwrap()),
                    Read::Pending => panic!("the stream never ended: {text}"),
                    Read::End => return (200, text),
                }
            }
        }
        let answer = if step["method"] == "GET" { route::get(&self.service, &request) } else { route::post(&self.service, &request) };
        (answer.status, answer.body)
    }
    fn stop(&self) {
        self.ask(&json!({"method":"POST","bodyText":"{\"action\":\"stop\"}"}));
    }
}

#[test]
fn the_android_pane_answers_and_asks_as_the_recorded_one() {
    let recording: Value = serde_json::from_slice(include_bytes!("../../../../../tests/fixtures/fn7-l7d/android-node.json")).unwrap();
    let base_env: Env = recording["baseEnv"].as_object().unwrap().iter().map(|(key, value)| (key.clone(), value.as_str().unwrap().to_owned())).collect();
    let mut frozen = Frozen::default();
    for case in recording["cases"].as_array().unwrap() {
        let machine = Machine::new();
        let sdk = machine.root().join("profile/android/sdk");
        write_sdk(&sdk, &case["spec"]["sdk"]);
        let service = Service::new(
            machine.clone(),
            machine.clone(),
            machine.clone(),
            ServiceConfig {
                root: machine.root().join("profile/android"),
                env: HashMap::new(),
                base_env: base_env.clone(),
                home: machine.root().join("home"),
                windows: false,
                arm64: case["spec"]["arm64"] == true,
            },
        );
        let pane = Pane { service, machine: machine.clone() };
        for (index, step) in case["steps"].as_array().unwrap().iter().enumerate() {
            let name = format!("{} {index}", case["name"].as_str().unwrap());
            let all = step["stop"] == "all";
            let recorded = asked(step["calls"].as_array().unwrap(), all);
            write_sdk(&sdk, &step["sdk"]);
            machine.next(&step["script"]);
            if step["crash"] == true {
                machine.crash();
                machine.asked_for(recorded.len(), LIMIT);
            }
            if all {
                pane.service.stop_all();
            }
            if step["release"] == true {
                machine.release();
                let deadline = Instant::now() + LIMIT;
                while pane.ask(&json!({"method":"GET"})).1.contains("ing\",\"step\"") || pane.ask(&json!({"method":"GET"})).1.contains("\"starting\"") {
                    assert!(Instant::now() < deadline, "{name}: the installation never ended");
                    std::thread::park_timeout(Duration::from_millis(5));
                }
            } else {
                let (status, body) = pane.ask(step);
                let native = json!({"status":status,"body":without_new_facts(&machine.recorded(&body))});
                frozen.row(&format!("{name} answer"), &json!({"status":step["expected"]["status"],"body":step["expected"]["body"]}), &native);
            }
            // An installation is asked for beside the answer.
            machine.asked_for(recorded.len(), LIMIT);
            frozen.row(&format!("{name} calls"), &json!(recorded), &json!(asked(&machine.calls(), all)));
            if name == "lifecycle 5" {
                pane.stop();
                machine.no_pictures_yet();
            }
        }
    }
    frozen.same_except(NO_JAVA);
}
