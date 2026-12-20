// Replays tests/fixtures/fn7-l7c/owned-login-node.json, which
// scripts/fn7/owned-login-oracle.mts wrote by running Node's real owned login control
// and writer registry with fake children. Each case retains one writer under one
// environment and asks the registry to stop or wait for the writers of another; the
// answer and whether the writer was asked to end must be Node's. A writer that obeys
// is a real child that ends when asked, one that ignores never closes, one that is
// closed has already ended. The children here only sleep.
use super::*;
use serde_json::Value;

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn7-l7c/owned-login-node.json"));

fn scoped(env: &Value, tag: &str) -> std::collections::BTreeMap<String, String> {
    env.as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| {
            let v = v.as_str().unwrap();
            let moved = if v.trim().is_empty() {
                v.to_owned()
            } else if let Some(at) = v.find('/').filter(|at| v[..*at].trim().is_empty()) {
                format!("{}{tag}{}", &v[..at], &v[at..])
            } else if let Some(rest) = v.strip_prefix("rel/") {
                format!("rel{tag}/{rest}")
            } else {
                v.to_owned()
            };
            (k.clone(), moved)
        })
        .collect()
}
