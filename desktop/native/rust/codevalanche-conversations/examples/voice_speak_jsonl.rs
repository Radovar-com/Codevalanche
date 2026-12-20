//! Scoreboard helper: says each JSON line `{"text","language","out"}` with the
//! natural voice through the app's own synthesis route and writes the WAV to
//! `out`. Prints one JSON line per request. Never touches the app's profile.
//!
//!   voice_speak_jsonl <resources> <onnxruntime.dll> <isolated profile> < cases.jsonl
use codevalanche_conversations::{
    http::Request,
    voice::{VoiceAuthorization, VoiceConfig, VoiceHost, VoiceOwners},
    Context, ProjectsContext, Result,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap, io::{self, BufRead}, path::PathBuf, sync::atomic::AtomicBool,
};

struct SyntheticAuthorizer;
impl VoiceAuthorization for SyntheticAuthorizer {
    fn authorize(&self, _context: &Context, _action: &str) -> Result<()> {
        Ok(())
    }
}

fn main() {
    let mut args = std::env::args_os().skip(1).map(PathBuf::from);
    let resources = args.next().expect("bundled resources");
    let ort = args.next().expect("ONNX library");
    let profile = args.next().expect("isolated synthetic profile");
    let context = Context::new(ProjectsContext {
        storage_root: profile.join("projects"),
        profile_dir: profile.clone(),
        home_dir: profile.join("home"),
        tenant_id: "voice-scoreboard".into(),
        owner_id: "synthetic".into(),
        now: "2026-11-27T00:00:00.000Z".into(),
        authorization: None,
    });
    let owners = VoiceOwners { authorization: &SyntheticAuthorizer, cloud: None, dialogue: None };
    let fields = BTreeMap::new();
    let signal = AtomicBool::new(false);
    let host = VoiceHost::new(VoiceConfig::for_profile(profile.clone(), ort)
        .with_bundled_natural_voice(&resources)).expect("synthetic voice host");
    for line in io::stdin().lock().lines() {
        let case: Value = serde_json::from_str(&line.unwrap()).expect("case JSON");
        let body = json!({"action": "speak", "text": case["text"], "language": case["language"],
            "voiceId": case.get("voiceId").cloned().unwrap_or(json!("local:F1")), "rate": 1});
        let answer = host.handle(&context, &Request {
            method: "POST", path: "/api/codevalanche-desktop/voice/synthesis",
            query: &fields, headers: &fields, body: &serde_json::to_vec(&body).unwrap(),
        }, &signal, &owners).expect("native route response");
        if answer.status == 200 {
            codevalanche_fs_journal::atomic::write_scratch_file(std::path::Path::new(case["out"].as_str().expect("out path")), &answer.body).expect("write WAV");
        }
        println!("{}", json!({"out": case["out"], "status": answer.status,
            "error": if answer.status == 200 { Value::Null } else { json!(String::from_utf8_lossy(&answer.body)) }}));
    }
    host.dispose().expect("dispose synthetic voice host");
}
