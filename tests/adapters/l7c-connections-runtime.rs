// Replays tests/fixtures/fn7-l7c/connections-runtime-node.json, which
// scripts/fn7/connections-runtime-oracle.mts wrote by running Node's real
// CodevalancheConnectionsRuntimeAuthority and the real route. Every step must
// answer, in the same key order, with the same models-cache identity, the same
// lease facts and the same listener notices.
use crate::configured::{
    authority::{activation_j, digest, legacy_alias_table, run_config_j, Lease, RuntimeAuthority},
    ojson::{self, J},
    route,
    schema::{RunConfig, PROVIDERS},
};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn7-l7c/connections-runtime-node.json"));
const INC: &str = "0b0b0b0b-1c1c-4d2d-8e3e-0f0f0f0f0f0f";

fn key<'a>(value: &'a J, name: &str) -> &'a J {
    value.get(name).unwrap_or_else(|| panic!("fixture lacks {name}"))
}
fn fill(value: &J) -> J {
    match value {
        J::Str(s) => J::Str(s.replace("$INC", INC)),
        J::Arr(items) => J::Arr(items.iter().map(fill).collect()),
        J::Obj(entries) => J::Obj(entries.iter().map(|(k, v)| (k.clone(), fill(v))).collect()),
        other => other.clone(),
    }
}
fn label(text: &str) -> String {
    text.replace(INC, "$INC")
}
fn provider_static(name: &str) -> &'static str {
    PROVIDERS.iter().copied().find(|p| *p == name).unwrap_or("not-a-provider")
}
fn names(value: &J) -> Vec<String> {
    match value {
        J::Arr(items) => items.iter().map(|v| v.as_str().unwrap().to_owned()).collect(),
        _ => Vec::new(),
    }
}

struct Player {
    authority: RuntimeAuthority,
    leases: HashMap<String, Option<Lease>>,
    disposers: HashMap<String, u64>,
    fired: Arc<Mutex<Vec<String>>>,
}
impl Player {
    fn new() -> Self {
        Self { authority: RuntimeAuthority::with_incarnation(INC), leases: HashMap::new(), disposers: HashMap::new(), fired: Arc::default() }
    }
    fn drain(&self) -> Vec<String> {
        std::mem::take(&mut *self.fired.lock().unwrap())
    }
    fn lease(&self, name: &str) -> Option<&Lease> {
        self.leases.get(name).and_then(Option::as_ref)
    }
    /// What the step produced, in the fixture's own vocabulary, as a comparable J.
    fn run(&mut self, step: &J) -> Vec<(String, String)> {
        let op = key(step, "op").as_str().unwrap();
        let mut out: Vec<(String, String)> = Vec::new();
        let mut put = |k: &str, v: String| out.push((k.to_owned(), v));
        match op {
            "apply" | "raw" => {
                let body = if op == "apply" {
                    fill(key(step, "body"))
                } else {
                    ojson::parse(&key(step, "text").as_str().unwrap().replace("$INC", INC)).expect("raw text parses")
                };
                let before = self.authority.models_authority_key();
                let answer = self.authority.apply(&body);
                let after = self.authority.models_authority_key();
                put("json", label(&answer.to_json()));
                put("modelsKey", after.clone().unwrap_or_else(|| "null".into()));
                put("retire", (before.is_some() && before != after).to_string());
                put("fired", self.drain().join(","));
            }
            "capture" => {
                let connection = key(step, "connectionId").as_str().unwrap();
                let provider = provider_static(key(step, "providerId").as_str().unwrap());
                match self.authority.capture(connection, provider) {
                    Err(code) => put("throws", code.into()),
                    Ok(lease) => {
                        match &lease {
                            None => put("lease", "null".into()),
                            Some(l) => put("lease", format!("{}|{}|{}", l.connection_id, l.provider_id, digest(&activation_j(&l.activation)))),
                        }
                        self.leases.insert(key(step, "as").as_str().unwrap().to_owned(), lease);
                    }
                }
            }
            "lease" => match self.lease(key(step, "name").as_str().unwrap()).cloned() {
                None => put("noLease", "true".into()),
                Some(lease) => {
                    put("isCurrent", self.authority.is_current(&lease).to_string());
                    put("eligible", self.authority.is_eligible_for_new_run(&lease).to_string());
                    match self.authority.read_credential(&lease) {
                        Ok(v) => put("credential", v),
                        Err(e) => put("credentialThrows", e.into()),
                    }
                    match self.authority.read_run_config(&lease) {
                        Ok(RunConfig::Empty) => put("runConfig", digest(&J::Obj(vec![]))),
                        Ok(c) => put("runConfig", digest(&run_config_j(&c))),
                        Err(e) => put("runConfigThrows", e.into()),
                    }
                }
            },
            "listen" => {
                let lease = step.get("lease").map(|n| n.as_str().unwrap());
                let name = key(step, "as").as_str().unwrap().to_owned();
                let held = lease.map(|n| self.lease(n).cloned());
                if matches!(held, Some(None)) {
                    put("noLease", "true".into());
                } else {
                    let fired = self.fired.clone();
                    let sink = name.clone();
                    let listener = Box::new(move || fired.lock().unwrap().push(sink));
                    let ambient = step.get("ambient").map(|a| provider_static(a.as_str().unwrap()));
                    let lease_ref = held.as_ref().and_then(|l| l.as_ref());
                    let revocation = key(step, "kind").as_str() == Some("revocation");
                    let id = if revocation {
                        self.authority.on_revocation(lease_ref, listener, ambient)
                    } else {
                        self.authority.on_new_run_eligibility_change(lease_ref, listener, ambient)
                    };
                    self.disposers.insert(name, id);
                    put("fired", self.drain().join(","));
                }
            }
            "dispose" => {
                self.authority.dispose(self.disposers[key(step, "name").as_str().unwrap()]);
            }
            "inventory" => {
                let (state, snapshot) = self.authority.public_inventory();
                put("state", state.into());
                put("snapshot", snapshot.map_or("null".into(), |s| digest(&s.to_j())));
            }
            "ambient" => {
                put("current", self.authority.is_ambient_current(step.get("providerId").and_then(J::as_str)).to_string());
                put("native", self.authority.has_native_snapshot().to_string());
            }
            "modelsKey" => put("key", self.authority.models_authority_key().unwrap_or_else(|| "null".into())),
            other => panic!("unknown step {other}"),
        }
        out
    }
}

/// The same facts, read out of Node's recorded result.
fn expected(step: &J, result: &J) -> Vec<(String, String)> {
    let op = key(step, "op").as_str().unwrap();
    let mut out: Vec<(String, String)> = Vec::new();
    let mut put = |k: &str, v: String| out.push((k.to_owned(), v));
    let text = |v: &J| match v {
        J::Null => "null".to_owned(),
        J::Str(s) => s.clone(),
        J::Bool(b) => b.to_string(),
        other => digest(other),
    };
    match op {
        "apply" | "raw" => {
            put("json", key(result, "json").as_str().unwrap().to_owned());
            put("modelsKey", text(key(result, "modelsKey")));
            put("retire", text(key(result, "retire")));
            put("fired", names(key(result, "fired")).join(","));
        }
        "capture" => {
            if let Some(code) = result.get("throws") {
                put("throws", text(code));
            } else {
                match key(result, "lease") {
                    J::Null => put("lease", "null".into()),
                    lease => put(
                        "lease",
                        format!("{}|{}|{}", text(key(lease, "connectionId")), text(key(lease, "providerId")), digest(key(lease, "activation"))),
                    ),
                }
            }
        }
        "lease" => {
            if result.get("noLease").is_some() {
                put("noLease", "true".into());
            } else {
                put("isCurrent", text(key(result, "isCurrent")));
                put("eligible", text(key(result, "eligible")));
                if let Some(v) = result.get("credential") { put("credential", text(v)) }
                if let Some(v) = result.get("credentialThrows") { put("credentialThrows", text(v)) }
                if let Some(v) = result.get("runConfig") { put("runConfig", digest(v)) }
                if let Some(v) = result.get("runConfigThrows") { put("runConfigThrows", text(v)) }
            }
        }
        "listen" => {
            if result.get("noLease").is_some() {
                put("noLease", "true".into());
            } else {
                put("fired", names(key(result, "fired")).join(","));
            }
        }
        "inventory" => {
            put("state", text(key(result, "state")));
            put("snapshot", match key(result, "snapshot") { J::Null => "null".into(), s => digest(s) });
        }
        "ambient" => {
            put("current", text(key(result, "current")));
            put("native", text(key(result, "native")));
        }
        "modelsKey" => put("key", text(key(result, "key"))),
        _ => {}
    }
    out
}

fn ojson_brief(step: &J) -> String {
    let mut text = String::new();
    fn write(v: &J, out: &mut String) {
        match v {
            J::Str(s) => ojson::write_string(out, s),
            J::Num(n) => out.push_str(&n.to_string()),
            J::Bool(b) => out.push_str(&b.to_string()),
            J::Null => out.push_str("null"),
            J::Arr(a) => { out.push('['); for x in a { write(x, out); out.push(','); } out.push(']'); }
            J::Obj(o) => { out.push('{'); for (k, x) in o { out.push_str(k); out.push(':'); write(x, out); out.push(','); } out.push('}'); }
        }
    }
    write(step, &mut text);
    text.chars().take(240).collect()
}

fn fixture() -> J {
    ojson::parse(FIXTURE).expect("fixture parses")
}
fn list(value: &J) -> &[J] {
    match value {
        J::Arr(items) => items,
        _ => panic!("fixture list expected"),
    }
}

#[test]
fn every_frozen_step_of_the_authority_answers_the_same() {
    let fixture = fixture();
    let (mut steps, mut wrong) = (0, Vec::new());
    for case in list(key(&fixture, "cases")) {
        let mut player = Player::new();
        let (played, results) = (list(key(case, "steps")), list(key(case, "results")));
        assert_eq!(played.len(), results.len());
        for (step, result) in played.iter().zip(results) {
            steps += 1;
            let (native, frozen) = (player.run(step), expected(step, result));
            if native != frozen {
                wrong.push(format!("{} {}\n  frozen {frozen:?}\n  native {native:?}", key(case, "id").as_str().unwrap(), ojson_brief(step)));
            }
        }
    }
    assert!(steps > 0);
    assert!(wrong.is_empty(), "{} of {steps} steps differ:\n{}", wrong.len(), wrong.join("\n"));
}

#[test]
fn the_frozen_providers_and_their_old_names_are_the_same() {
    let fixture = fixture();
    assert_eq!(names(key(&fixture, "providers")), PROVIDERS);
    let J::Obj(aliases) = key(&fixture, "aliasTable") else { panic!("alias table") };
    let frozen: Vec<(&str, Option<&str>)> = aliases.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    assert_eq!(legacy_alias_table(), frozen);
}

#[test]
fn every_frozen_call_of_the_reload_route_answers_the_same() {
    let fixture = fixture();
    let authority = crate::connections_runtime::RuntimeAuthority::with_incarnation(INC);
    let mut wrong = Vec::new();
    for step in list(key(key(&fixture, "route"), "steps")) {
        let env = |name: &str| key(step, "env").get(name).and_then(J::as_str);
        let presented = |name: &str| {
            let sent: Vec<&str> = list(key(step, "headers"))
                .iter()
                .map(list)
                .filter(|pair| pair[0].as_str().unwrap().eq_ignore_ascii_case(name))
                .map(|pair| pair[1].as_str().unwrap())
                .collect();
            (!sent.is_empty()).then(|| sent.join(", "))
        };
        let body = key(step, "body").as_str().unwrap_or_default().replace("$INC", INC);
        let reply = route::serve(
            &authority,
            env("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN"),
            env("CODEVALANCHE_DESKTOP_ADMISSION_SECRET"),
            presented("x-codevalanche-desktop-launch-token").as_deref(),
            presented("x-codevalanche-desktop-admission").as_deref(),
            body.as_bytes(),
        );
        let result = key(step, "result");
        let J::Num(status) = key(result, "status") else { panic!("status") };
        let frozen = (status.to_string(), key(result, "body").as_str().unwrap().to_owned());
        let native = (reply.status.to_string(), label(&reply.body));
        if native != frozen {
            wrong.push(format!("{}\n  frozen {frozen:?}\n  native {native:?}", ojson_brief(step)));
        }
        assert_eq!(key(result, "contentType").as_str(), Some(route::HEADERS[0].1));
        assert_eq!(key(result, "cacheControl").as_str(), Some(route::HEADERS[1].1));
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
